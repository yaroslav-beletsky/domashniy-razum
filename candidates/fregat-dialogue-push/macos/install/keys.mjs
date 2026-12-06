// Only invoked as the dedicated UID. No TLS, network calls or private output.
import fs from 'node:fs';
import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { execFileSync } from 'node:child_process';

const names = ['mac-ed25519.pem', 'projection-ed25519.pem'];
const marker = 'station-dialogue-0.4.0 NONSECRET backup canary\n';
const prefix = Buffer.from('302a300506032b6570032100', 'hex');
const assert = ok => { if (!ok) throw new Error('key stage refused'); };

export function operate(action, dir, uid, gid) {
  assert(uid !== 0 && process.getuid() === uid && process.getgid() === gid);
  const d = fs.lstatSync(dir);
  assert(d.isDirectory() && d.uid === uid && d.gid === gid && (d.mode & 0o7777) === 0o700);
  const paths = names.map(name => `${dir}/${name}`);
  const listed = fs.readdirSync(dir);
  assert(listed.every(name => names.includes(name)));
  const flags = fs.constants;
  const read = path => {
    if (process.platform === 'darwin') {
      const listing = execFileSync('/bin/ls', ['-lde', path], { encoding: 'utf8' }).trimEnd();
      assert(!listing.includes('\n') && !listing.split(' ')[0].includes('+'));
    }
    const fd = fs.openSync(path, flags.O_RDONLY | flags.O_NOFOLLOW | flags.O_NONBLOCK);
    try {
      const st = fs.fstatSync(fd);
      assert(st.isFile() && st.uid === uid && st.gid === gid && st.nlink === 1 && (st.mode & 0o7777) === 0o400 && st.size > 0 && st.size <= 1024);
      return fs.readFileSync(fd);
    } finally { fs.closeSync(fd); }
  };
  const put = (path, data) => {
    const fd = fs.openSync(path, flags.O_WRONLY | flags.O_CREAT | flags.O_EXCL | flags.O_NOFOLLOW, 0o400);
    try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
  };
  const verifyCanary = () => paths.forEach(p => assert(read(p).equals(Buffer.from(marker))));
  const pub = (buf) => {
    try {
      const priv = createPrivateKey(buf);
      assert(priv.asymmetricKeyType === 'ed25519');
      const der = createPublicKey(priv).export({ type: 'spki', format: 'der' });
      assert(der.length === prefix.length + 32 && der.subarray(0, prefix.length).equals(prefix));
      return der.subarray(prefix.length);
    } finally { buf.fill(0); }
  };
  if (action === 'canary') {
    assert(listed.length === 0);
    paths.forEach(p => put(p, marker));
  } else if (action === 'check-canary') {
    verifyCanary();
  } else if (action === 'issue') {
    verifyCanary();
    paths.forEach(p => {
      fs.unlinkSync(p);
      const pem = Buffer.from(generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }));
      try { put(p, pem); } finally { pem.fill(0); }
    });
    return operate('public', dir, uid, gid);
  } else if (action === 'public') {
    const keys = paths.map(p => pub(read(p)));
    assert(!keys[0].equals(keys[1]));
    return Buffer.concat(keys);
  } else if (action === 'destroy') {
    // At sender privilege: unlink only the two known names, never follow links.
    listed.forEach(name => fs.unlinkSync(`${dir}/${name}`));
  } else {
    assert(false);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    if (process.argv.length !== 3 || process.platform !== 'darwin') throw new Error();
    const out = operate(process.argv[2], '/Library/StationDialogue/private', 450, 450);
    if (out) process.stdout.write(out);
  } catch { process.stderr.write('Dialogue key stage refused\n'); process.exitCode = 1; }
}
