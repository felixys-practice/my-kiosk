import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const dbmlPath = new URL('../prisma/dbml/schema.dbml', import.meta.url);
const prismaCli = fileURLToPath(
  new URL('../node_modules/prisma/build/index.js', import.meta.url),
);

// DBML 생성에 성공한 경우에만 전체 테이블을 포함하는 기본 뷰를 추가한다.
execFileSync(process.execPath, [prismaCli, 'generate', '--generator', 'dbml'], {
  cwd: projectRoot,
  stdio: 'inherit',
});

const dbml = readFileSync(dbmlPath, 'utf8');
const tableNames = [...dbml.matchAll(/^Table\s+("[^"]+"|[^\s{]+)\s*\{/gm)].map(
  (match) => match[1],
);
if (tableNames.length === 0) {
  throw new Error('생성한 DBML에서 테이블을 찾을 수 없습니다.');
}

const defaultView = `DiagramView Default {\n  Tables {\n${tableNames
  .map((name) => `    ${name}`)
  .join('\n')}\n  }\n}\n`;
writeFileSync(dbmlPath, `${dbml.trimEnd()}\n\n${defaultView}`);
console.log(`DiagramView Default에 테이블 ${tableNames.length}개를 포함했습니다.`);
