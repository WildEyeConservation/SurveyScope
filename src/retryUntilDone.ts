type Result<T> = { data: T; errors?: readonly { message: string }[] | null };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function dataOrThrow<T>({ data, errors }: Result<T>): T {
  if (errors?.length) {
    throw new Error(errors.map((e) => e.message).join('; '));
  }
  return data;
}

export async function retryUntilDone<T>(
  run: () => Promise<T>,
  isCancelled: () => boolean,
  label: string,
  { firstDelayMs = 1000, maxDelayMs = 30000 } = {},
): Promise<T | undefined> {
  for (let delay = firstDelayMs; ; delay = Math.min(delay * 2, maxDelayMs)) {
    if (isCancelled()) return undefined;
    try {
      return await run();
    } catch (error) {
      if (isCancelled()) return undefined;
      console.warn(`${label} failed, retrying`, error);
    }
    await sleep(delay);
  }
}

export async function awaitLatest(ref: { current: Promise<unknown> }) {
  for (;;) {
    const pending = ref.current;
    await pending;
    if (pending === ref.current) return;
  }
}
