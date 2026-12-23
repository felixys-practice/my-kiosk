export type PgCallOutcome<T> =
  { ok: true; value: T } | { ok: false; reason: string };

/**
 * PG 호출을 응답 제한 시간 안에 끝낸다
 * - 예외와 시간 초과는 던지지 않고 실패 사유로 돌려준다. 실패의 의미(결과 불명·조회 오류)는 호출자가 정한다
 * @param label 실패 사유 앞에 붙는 호출 이름
 * @param timeoutSeconds 응답 제한 시간(초)
 * @param call 중단 신호를 받아 PG를 호출하는 함수
 */
export async function callPg<T>(
  label: string,
  timeoutSeconds: number,
  call: (signal: AbortSignal) => Promise<T>,
): Promise<PgCallOutcome<T>> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<PgCallOutcome<T>>((resolve) => {
    timer = setTimeout(() => {
      resolve({ ok: false, reason: `${label} 응답 시간 초과` });
      controller.abort();
    }, timeoutSeconds * 1000);
  });
  const succeed = async (): Promise<PgCallOutcome<T>> => ({
    ok: true,
    value: await call(controller.signal),
  });
  try {
    return await Promise.race([succeed(), timeout]);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: `${label} 오류: ${message}` };
  } finally {
    clearTimeout(timer);
  }
}
