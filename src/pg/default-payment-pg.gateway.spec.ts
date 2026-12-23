import { vi } from 'vitest';
import { ConfigService } from '@nestjs/config';
import { DefaultPaymentPgGateway } from './default-payment-pg.gateway';
import type { PaymentPgAdapter } from './payment-pg.adapter';
import { rejectOnAbort } from '../../test/helpers/reject-on-abort';

describe('DefaultPaymentPgGateway', () => {
  const pgTimeoutSeconds = 10;
  const request = { paymentId: 'payment-1', amount: 15000 };

  function gatewayWith(
    requestApproval: PaymentPgAdapter['requestApproval'],
  ): DefaultPaymentPgGateway {
    return new DefaultPaymentPgGateway({ requestApproval }, {
      get: (path: string) =>
        path === 'payment.pgTimeoutSeconds' ? pgTimeoutSeconds : undefined,
    } as unknown as ConfigService);
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    [
      '연결 거부 Error',
      Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), {
        code: 'ECONNREFUSED',
      }),
      'PG 승인 요청 오류: connect ECONNREFUSED 127.0.0.1:443',
    ],
    ['Error가 아닌 값', 'socket hang up', 'PG 승인 요청 오류: socket hang up'],
  ])(
    'PG사별 어댑터가 %s(으)로 거부하면 UNKNOWN이다',
    async (_kind, error, reason) => {
      const gateway = gatewayWith(() =>
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- Error가 아닌 값의 거부도 검사한다
        Promise.reject(error),
      );

      await expect(gateway.requestApproval(request)).resolves.toEqual({
        result: 'UNKNOWN',
        reason,
      });
    },
  );

  it('중단 신호에 반응해 거부하는 어댑터라도 응답 제한 시간을 넘기면 호출을 중단하고 시간 초과 사유의 UNKNOWN이다', async () => {
    vi.useFakeTimers();
    let adapterSignal: AbortSignal | undefined;
    const gateway = gatewayWith((_request, signal) => {
      adapterSignal = signal;
      return rejectOnAbort(signal);
    });

    const pending = gateway.requestApproval(request);
    await vi.advanceTimersByTimeAsync(pgTimeoutSeconds * 1000);

    await expect(pending).resolves.toEqual({
      result: 'UNKNOWN',
      reason: 'PG 승인 요청 응답 시간 초과',
    });
    expect(adapterSignal?.aborted).toBe(true);
  }, 1000);

  it('PG사별 어댑터가 Promise를 돌려주기 전에 예외를 던져도 UNKNOWN이다', async () => {
    const gateway = gatewayWith(() => {
      throw new Error('요청 직렬화 실패');
    });

    await expect(gateway.requestApproval(request)).resolves.toEqual({
      result: 'UNKNOWN',
      reason: 'PG 승인 요청 오류: 요청 직렬화 실패',
    });
  });

  it('PG사별 어댑터가 제한 시간 안에 돌려준 결과는 바꾸지 않는다', async () => {
    const gateway = gatewayWith(() =>
      Promise.resolve({ result: 'REJECTED', reason: '카드 한도 초과' }),
    );

    await expect(gateway.requestApproval(request)).resolves.toEqual({
      result: 'REJECTED',
      reason: '카드 한도 초과',
    });
  });
});
