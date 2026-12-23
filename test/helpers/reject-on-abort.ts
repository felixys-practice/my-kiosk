/** 응답하지 않다가 중단 신호를 받으면 fetch처럼 AbortError로 거부하는 PG 호출 */
export function rejectOnAbort<T>(signal: AbortSignal): Promise<T> {
  return new Promise<T>((_resolve, reject) => {
    signal.addEventListener('abort', () =>
      reject(new DOMException('aborted', 'AbortError')),
    );
  });
}
