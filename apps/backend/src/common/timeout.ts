/** `p`, or a rejection with `message` when it takes longer than `ms`. The work behind `p` is not cancelled. */
export function withTimeout<T>(p: Promise<T>, ms: number, message = `timed out after ${ms / 1000} s`): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}
