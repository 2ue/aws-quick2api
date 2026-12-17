// An unref'ed production timer cannot keep an isolated test worker alive on its own.
export function waitForBackground<T>(task: Promise<T>, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), 5_000);
    task.then(resolve, reject).finally(() => clearTimeout(deadline));
  });
}
