// Amplify rejects with the raw { data, errors } response, not an Error.
export function isConditionFailure(err: unknown): boolean {
  const errors = (
    err as { errors?: { errorType?: string; message?: string }[] } | null
  )?.errors;
  const text = Array.isArray(errors)
    ? errors.map((e) => `${e.errorType ?? ''} ${e.message ?? ''}`).join(' ')
    : String((err as Error)?.message ?? err);
  return /ConditionalCheckFailed|conditional request failed/i.test(text);
}
