// Every detached integration must be observable by tests and graceful shutdown.
const tasks = new Set<Promise<unknown>>();
export function background<T>(task: Promise<T>): void {
  const tracked = task.catch(() => {}).finally(() => tasks.delete(tracked));
  tasks.add(tracked);
}
export async function drainBackground(): Promise<void> {
  while (tasks.size) await Promise.all([...tasks]);
}
