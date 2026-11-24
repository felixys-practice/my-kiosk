# 스키마 다이어그램 상태

`schema.dbml`과 `schema.dbdiagram`은 과거에 생성한 스키마 자료이며 현재 Prisma 스키마와 일치한다고 보장하지 않는다. 특히 `schema.dbdiagram`에 남은 `refund_locks`는 2026-10-30 제거된 테이블이다. 현재 모델은 `../schema.prisma`를 기준으로 확인한다. 구형 테이블의 생성·삭제 마이그레이션은 순차 적용을 위해 보존한다.

## schema.dbml 업데이트

프로젝트 루트에서 다음 명령어를 실행하면 `prisma/schema.prisma`의 `dbml` 생성기를 사용해 `prisma/dbml/schema.dbml`을 다시 생성하고, 모든 테이블을 포함한 `DiagramView Default`를 파일 끝에 추가한다.

```bash
npm run prisma:dbml
```

이 명령어는 기존 `schema.dbml`을 덮어쓴다. DB에 마이그레이션을 적용하거나 `schema.dbdiagram`을 갱신하지는 않는다.

`npx prisma generate --generator dbml`을 직접 실행하면 `DiagramView Default`가 추가되지 않으므로, 기본 뷰가 필요할 때는 위 명령어를 사용한다.
