/**
 * Alfred engine: реальный ONNX (alfred-1, rubert-tiny2 int8) + WordPiece
 * токенизатор. Порт inference/src/{tokenizer,postprocess,nlu.service}.ts из
 * read-only источника ~/Documents/home/home-nlu-spec (без демо-сервера).
 *
 * Модель НЕ копируется в репозиторий: каталог задаётся ALFRED_MODEL_DIR
 * (по умолчанию — исходный каталог home-nlu-spec/inference/models).
 */
import * as ort from 'onnxruntime-node';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AlfredPrediction, AlfredSlot } from './types.js';

// ---------- tokenizer (порт NluTokenizer) ----------

interface TokenizerJson {
  model: {
    vocab: Record<string, number>;
    continuing_subword_prefix?: string;
    max_input_chars_per_word?: number;
  };
  normalizer?: { lowercase?: boolean } | null;
}

interface Encoded {
  inputIds: number[];
  attentionMask: number[];
  wordIds: (number | null)[];
  tokens: string[];
}

class NluTokenizer {
  private vocab = new Map<string, number>();
  private unkId = 1;
  private clsId = 2;
  private sepId = 3;
  private padId = 0;
  private continuingPrefix = '##';
  private maxInputCharsPerWord = 100;
  private lowercase = true;

  constructor(private maxLength: number) {}

  initialize(tokenizerDir: string): void {
    const data: TokenizerJson = JSON.parse(
      fs.readFileSync(path.join(tokenizerDir, 'tokenizer.json'), 'utf-8'),
    );
    for (const [token, id] of Object.entries(data.model.vocab)) this.vocab.set(token, id);
    this.unkId = this.vocab.get('[UNK]') ?? 1;
    this.clsId = this.vocab.get('[CLS]') ?? 2;
    this.sepId = this.vocab.get('[SEP]') ?? 3;
    this.padId = this.vocab.get('[PAD]') ?? 0;
    this.continuingPrefix = data.model.continuing_subword_prefix || '##';
    this.maxInputCharsPerWord = data.model.max_input_chars_per_word || 100;
    if (data.normalizer?.lowercase !== undefined) this.lowercase = data.normalizer.lowercase;
  }

  private tokenizeWord(word: string): number[] {
    if (word.length > this.maxInputCharsPerWord) return [this.unkId];
    const subTokens: number[] = [];
    let start = 0;
    while (start < word.length) {
      let end = word.length;
      let found = false;
      while (start < end) {
        let substr = word.slice(start, end);
        if (start > 0) substr = this.continuingPrefix + substr;
        const id = this.vocab.get(substr);
        if (id !== undefined) {
          subTokens.push(id);
          found = true;
          break;
        }
        end--;
      }
      if (!found) return [this.unkId];
      start = end;
    }
    return subTokens;
  }

  private isPunctuation(char: string): boolean {
    const code = char.charCodeAt(0);
    if (
      (code >= 33 && code <= 47) ||
      (code >= 58 && code <= 64) ||
      (code >= 91 && code <= 96) ||
      (code >= 123 && code <= 126)
    ) {
      return true;
    }
    if (code > 127) {
      return /[\u2000-\u206F\u2E00-\u2E7F\u3000-\u303F\uFE10-\uFE6F\uFF01-\uFF0F\uFF1A-\uFF20\uFF3B-\uFF40\uFF5B-\uFF65]/.test(
        char,
      );
    }
    return false;
  }

  private preTokenize(text: string): string[] {
    const tokens: string[] = [];
    let current = '';
    for (const char of text) {
      if (/\s/.test(char)) {
        if (current) {
          tokens.push(current);
          current = '';
        }
      } else if (this.isPunctuation(char)) {
        if (current) {
          tokens.push(current);
          current = '';
        }
        tokens.push(char);
      } else {
        current += char;
      }
    }
    if (current) tokens.push(current);
    return tokens;
  }

  encode(text: string): Encoded {
    const normalizedText = this.lowercase ? text.toLowerCase() : text;
    const preTokens = this.preTokenize(normalizedText);
    const originalWords = text.split(/\s+/).filter((w) => w.length > 0);

    const preTokenToOrigWord: number[] = [];
    let origIdx = 0;
    let consumed = 0;
    for (const preToken of preTokens) {
      while (origIdx < originalWords.length) {
        const origLower = this.lowercase
          ? originalWords[origIdx].toLowerCase()
          : originalWords[origIdx];
        if (consumed >= origLower.length) {
          origIdx++;
          consumed = 0;
        } else {
          break;
        }
      }
      preTokenToOrigWord.push(Math.min(origIdx, originalWords.length - 1));
      consumed += preToken.length;
    }

    const allTokenIds: number[] = [this.clsId];
    const wordIds: (number | null)[] = [null];
    for (let ptIdx = 0; ptIdx < preTokens.length; ptIdx++) {
      const subIds = this.tokenizeWord(preTokens[ptIdx]);
      const origWordIdx = preTokenToOrigWord[ptIdx];
      for (const id of subIds) {
        allTokenIds.push(id);
        wordIds.push(origWordIdx);
      }
    }
    allTokenIds.push(this.sepId);
    wordIds.push(null);

    const inputIds: number[] = [];
    const attentionMask: number[] = [];
    const finalWordIds: (number | null)[] = [];
    for (let i = 0; i < this.maxLength; i++) {
      if (i < allTokenIds.length) {
        inputIds.push(allTokenIds[i]);
        attentionMask.push(1);
        finalWordIds.push(wordIds[i]);
      } else {
        inputIds.push(this.padId);
        attentionMask.push(0);
        finalWordIds.push(null);
      }
    }
    return { inputIds, attentionMask, wordIds: finalWordIds, tokens: originalWords };
  }
}

// ---------- postprocess (порт decodeMultiAction) ----------

function softmax(logits: number[]): number[] {
  const max = Math.max(...logits);
  const exps = logits.map((l) => Math.exp(l - max));
  const sum = exps.reduce((a, b) => a + b, 0);
  return exps.map((e) => e / sum);
}

function decodeMultiAction(
  actionLogits: number[][],
  slotLogits: number[][],
  id2action: Record<number, string>,
  id2slot: Record<number, string>,
  tokens: string[],
  wordIds: (number | null)[],
  originalText: string,
): AlfredPrediction[] {
  const numTokens = tokens.length;
  const wordActions = Array(numTokens)
    .fill(null)
    .map(() => ({ action: 'O', confidence: 0 }));
  const wordSlots = Array(numTokens)
    .fill(null)
    .map(() => ({ tag: 'O', confidence: 0 }));

  let prev: number | null = null;
  for (let i = 0; i < wordIds.length && i < actionLogits.length; i++) {
    const wid = wordIds[i];
    if (wid === null || wid === undefined || wid === prev) {
      prev = wid;
      continue;
    }
    if (wid < numTokens) {
      const ap = softmax(actionLogits[i]);
      const ai = ap.indexOf(Math.max(...ap));
      wordActions[wid] = { action: id2action[ai] || 'O', confidence: ap[ai] };
      const sp = softmax(slotLogits[i]);
      const si = sp.indexOf(Math.max(...sp));
      wordSlots[wid] = { tag: id2slot[si] || 'O', confidence: sp[si] };
    }
    prev = wid;
  }

  const segments: { action: string; wordIndices: number[]; confidences: number[] }[] = [];
  let current: (typeof segments)[0] | null = null;
  for (let i = 0; i < numTokens; i++) {
    const { action, confidence } = wordActions[i];
    if (action === 'O' || action === 'out_of_scope') {
      if (current) {
        segments.push(current);
        current = null;
      }
      if (action === 'out_of_scope') {
        segments.push({ action: 'out_of_scope', wordIndices: [i], confidences: [confidence] });
      }
      continue;
    }
    if (current && current.action === action) {
      current.wordIndices.push(i);
      current.confidences.push(confidence);
    } else {
      if (current) segments.push(current);
      current = { action, wordIndices: [i], confidences: [confidence] };
    }
  }
  if (current) segments.push(current);

  if (segments.length === 0) {
    const avgConf =
      wordActions.reduce((s, w) => s + w.confidence, 0) / Math.max(numTokens, 1);
    return [{ action: 'out_of_scope', slots: [], confidence: avgConf }];
  }

  const merged: typeof segments = [];
  for (const seg of segments) {
    const last = merged[merged.length - 1];
    if (last && last.action === seg.action) {
      last.wordIndices.push(...seg.wordIndices);
      last.confidences.push(...seg.confidences);
    } else {
      merged.push({ ...seg });
    }
  }

  return merged.map((seg) => {
    const avgConf = seg.confidences.reduce((a, b) => a + b, 0) / seg.confidences.length;
    const slots: AlfredSlot[] = [];
    let currentSlot: { entity: string; words: string[]; startIdx: number; confidences: number[] } | null =
      null;
    const minIdx = Math.min(...seg.wordIndices);
    const maxIdx = Math.max(...seg.wordIndices);

    const buildSlot = (slot: {
      entity: string;
      words: string[];
      startIdx: number;
      confidences: number[];
    }): AlfredSlot => {
      const value = slot.words.join(' ');
      const avg = slot.confidences.reduce((a, b) => a + b, 0) / slot.confidences.length;
      return { entity: slot.entity, value, confidence: avg };
    };

    for (let i = minIdx; i <= maxIdx; i++) {
      const { tag, confidence } = wordSlots[i];
      if (tag.startsWith('B-')) {
        if (currentSlot) slots.push(buildSlot(currentSlot));
        currentSlot = { entity: tag.slice(2), words: [tokens[i]], startIdx: i, confidences: [confidence] };
      } else if (tag.startsWith('I-') && currentSlot && tag.slice(2) === currentSlot.entity) {
        currentSlot.words.push(tokens[i]);
        currentSlot.confidences.push(confidence);
      } else {
        if (currentSlot) {
          slots.push(buildSlot(currentSlot));
          currentSlot = null;
        }
      }
    }
    if (currentSlot) slots.push(buildSlot(currentSlot));

    return { action: seg.action, slots, confidence: avgConf };
  });
}

// ---------- engine ----------

export interface AlfredEngine {
  predict(text: string): Promise<AlfredPrediction[]>;
  modelDir: string;
}

class OnnxAlfredEngine implements AlfredEngine {
  private session: ort.InferenceSession | null = null;
  private tokenizer: NluTokenizer | null = null;
  private id2action: Record<number, string> = {};
  private id2slot: Record<number, string> = {};
  private numActions = 0;
  private numSlots = 0;
  private maxLength = 64;

  constructor(readonly modelDir: string) {}

  async initialize(): Promise<void> {
    const config = JSON.parse(fs.readFileSync(path.join(this.modelDir, 'config.json'), 'utf-8'));
    this.maxLength = config.max_length ?? 64;

    const action2id: Record<string, number> = JSON.parse(
      fs.readFileSync(path.join(this.modelDir, 'action2id.json'), 'utf-8'),
    );
    const slot2id: Record<string, number> = JSON.parse(
      fs.readFileSync(path.join(this.modelDir, 'slot2id.json'), 'utf-8'),
    );
    for (const [k, v] of Object.entries(action2id)) this.id2action[v] = k;
    for (const [k, v] of Object.entries(slot2id)) this.id2slot[v] = k;
    this.numActions = Object.keys(action2id).length;
    this.numSlots = Object.keys(slot2id).length;

    this.session = await ort.InferenceSession.create(path.join(this.modelDir, 'model.onnx'), {
      executionProviders: ['cpu'],
    });
    this.tokenizer = new NluTokenizer(this.maxLength);
    this.tokenizer.initialize(path.join(this.modelDir, 'tokenizer'));
  }

  async predict(text: string): Promise<AlfredPrediction[]> {
    if (!this.session || !this.tokenizer) throw new Error('alfred engine not initialized');
    // alfred-1 (rubert-tiny2) обучен на нижнем регистре: корпус home-nlu-spec
    // уже был в нижнем регистре, а tokenizer.json несёт BertNormalizer
    // lowercase:false — артефакт экспорта, который eval на нижнерегистровом
    // golden-наборе не вскрывал. Реальный ASR даёт заглавную первую букву
    // («Выключи …»): глагол уходил в [UNK]-подслова, action-голова
    // деградировала до turn_on (инверсия «выключи», инцидент 26.11.2026),
    // слоты при этом оставались верными. Вход нормализуем к нижнему регистру.
    const input = text.toLowerCase();
    const encoded = this.tokenizer.encode(input);
    const feeds = {
      input_ids: new ort.Tensor('int64', BigInt64Array.from(encoded.inputIds.map(BigInt)), [
        1,
        this.maxLength,
      ]),
      attention_mask: new ort.Tensor(
        'int64',
        BigInt64Array.from(encoded.attentionMask.map(BigInt)),
        [1, this.maxLength],
      ),
    };
    const results = await this.session.run(feeds);
    const actionFlat = Array.from(results.action_logits.data as Float32Array);
    const slotFlat = Array.from(results.slot_logits.data as Float32Array);

    const actionLogits: number[][] = [];
    const slotLogits: number[][] = [];
    for (let i = 0; i < this.maxLength; i++) {
      actionLogits.push(actionFlat.slice(i * this.numActions, (i + 1) * this.numActions));
      slotLogits.push(slotFlat.slice(i * this.numSlots, (i + 1) * this.numSlots));
    }
    return decodeMultiAction(
      actionLogits,
      slotLogits,
      this.id2action,
      this.id2slot,
      encoded.tokens,
      encoded.wordIds,
      input,
    );
  }
}

export function defaultModelDir(): string {
  return (
    process.env.ALFRED_MODEL_DIR ??
    path.join(os.homedir(), 'Documents', 'home', 'home-nlu-spec', 'inference', 'models')
  );
}

export function modelAvailable(dir = defaultModelDir()): boolean {
  try {
    return (
      fs.existsSync(path.join(dir, 'model.onnx')) &&
      fs.existsSync(path.join(dir, 'tokenizer', 'tokenizer.json')) &&
      fs.existsSync(path.join(dir, 'action2id.json')) &&
      fs.existsSync(path.join(dir, 'slot2id.json'))
    );
  } catch {
    return false;
  }
}

let enginePromise: Promise<AlfredEngine | null> | null = null;

/** Ленивый синглтон: null, если модель недоступна (режимы тогда честно молчат). */
export function getEngine(): Promise<AlfredEngine | null> {
  if (!enginePromise) {
    enginePromise = (async () => {
      const dir = defaultModelDir();
      if (!modelAvailable(dir)) return null;
      const engine = new OnnxAlfredEngine(dir);
      await engine.initialize();
      return engine;
    })().catch((e) => {
      console.error('[alfred] engine init failed:', String(e).slice(0, 300));
      return null;
    });
  }
  return enginePromise;
}

/** Тестовый хук: подменить движок (null — сбросить к ленивой загрузке). */
export function _setEngineForTests(engine: AlfredEngine | null): void {
  enginePromise = engine ? Promise.resolve(engine) : null;
}
