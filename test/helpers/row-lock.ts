import type {
  PrismaService,
  TransactionClient,
} from '../../src/prisma/prisma.service';

/**
 * 테스트 트랜잭션 때문에 잠금을 기다리는 요청이 정해진 수가 될 때까지 기다린다
 * - 같은 행을 기다리는 두 번째 요청은 첫 번째 요청에 막히므로, 간접으로 막힌 요청도 센다
 * - 기다리는 요청 수만 세며, 같은 행을 기다리는지는 확인하지 않는다
 * @param tx 행을 잠그고 있는 테스트 트랜잭션
 * @param count 기다리는 요청 수
 */
async function waitForLockWaiters(
  tx: TransactionClient,
  count: number,
): Promise<void> {
  await vi.waitFor(
    async () => {
      const [{ waiting }] = await tx.$queryRaw<{ waiting: number }[]>`
        WITH RECURSIVE blocked(pid) AS (
          SELECT pg_backend_pid()
          UNION
          SELECT waiter.pid
            FROM (SELECT DISTINCT pid FROM pg_locks WHERE NOT granted) waiter
            JOIN blocked ON blocked.pid = ANY(pg_blocking_pids(waiter.pid))
        )
        SELECT COUNT(*)::int - 1 AS waiting FROM blocked`;
      expect(waiting).toBe(count);
    },
    { timeout: 3000, interval: 20 },
  );
}

/**
 * 테스트 트랜잭션이 행을 잠근 동안 요청을 보내고, 모든 요청이 잠금을 기다리면 커밋해 풀어 준다
 * @param prisma 트랜잭션을 열 클라이언트
 * @param lock 행을 잠그는 쿼리
 * @param send 요청을 보내고 응답 Promise 목록을 반환하는 함수
 * @param whileBlocked 요청이 모두 기다리는 동안 실행할 확인
 * @returns 요청 순서대로 받은 응답
 */
export async function sendWhileRowLocked<T>(
  prisma: PrismaService,
  lock: (tx: TransactionClient) => Promise<unknown>,
  send: () => Promise<T>[],
  whileBlocked?: (tx: TransactionClient) => Promise<void>,
): Promise<T[]> {
  let inFlight: Promise<T>[] = [];
  await prisma.$transaction(async (tx) => {
    await lock(tx);
    inFlight = send();
    await waitForLockWaiters(tx, inFlight.length);
    await whileBlocked?.(tx);
  });
  return Promise.all(inFlight);
}
