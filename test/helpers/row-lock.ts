import type {
  PrismaService,
  TransactionClient,
} from '../../src/prisma/prisma.service';

/**
 * 테스트 트랜잭션 때문에 잠금을 기다리는 요청이 정해진 수가 될 때까지 기다린다
 * - 같은 행을 기다리는 두 번째 요청은 첫 번째 요청에 막히므로, 간접으로 막힌 요청도 센다
 * @param tx 행을 잠그고 있는 테스트 트랜잭션
 * @param count 기다리는 요청 수
 */
export async function waitForLockWaiters(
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
 * 테스트 트랜잭션이 행을 잠근 채로 작업을 실행하고, 작업이 끝나면 커밋한다
 * @param prisma 트랜잭션을 열 클라이언트
 * @param lock 행을 잠그는 쿼리
 * @param whileLocked 잠긴 동안 실행할 작업
 * @returns 작업의 반환값
 */
export async function withRowLock<T>(
  prisma: PrismaService,
  lock: (tx: TransactionClient) => Promise<unknown>,
  whileLocked: (tx: TransactionClient) => Promise<T>,
): Promise<T> {
  return prisma.$transaction(async (tx) => {
    await lock(tx);
    return whileLocked(tx);
  });
}
