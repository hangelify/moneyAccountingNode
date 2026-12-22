# HAN-64 Образцы выписок maib: обезличенные фикстуры — план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** скрипт превращает настоящую PDF-выписку maib в обезличенный JSON текстовых элементов и синтетический PDF; в репо лежат фикстуры двух выгрузок и README с описанием формата.

**Architecture:** CLI `scripts/bank-statement-fixtures.ts` + модули в `scripts/bank-statement-fixtures/`: извлечение (pdfjs-dist) → поиск личных данных по шапке → замена → проверка утечек → сборка PDF (pdf-lib) → проверка круговой поездки → запись. Любая проверка не прошла → ничего не записано, код выхода 1. Сырые (не обезличенные) данные на диск не пишутся никогда.

**Tech Stack:** Node 22, TypeScript (`module: nodenext`, CJS), ts-node, pdfjs-dist 6.x (ESM, через `import()` из `pdfjs-dist/legacy/build/pdf.mjs`), pdf-lib 1.17 + @pdf-lib/fontkit, шрифт Liberation Sans (SIL OFL 1.1).

**Spec:** `docs/superpowers/specs/2026-12-13-han-64-maib-statement-fixtures-design.md`

## Global Constraints

- Настоящий PDF и любые личные значения (ФИО, номер счёта, IBAN, последние 4 цифры карты) не попадают в git, в т.ч. в план, коммиты, README и конфиги. Личные значения находятся только по шапке во время запуска.
- Замены: ФИО → `ION POPESCU`, сокращённая форма (`ИМЯ Ф.`) → `ION P.`; счёт → `1` + нули + `1` той же длины; IBAN → `MD00` + следующие 2 буквы исходного IBAN + фиктивный счёт, дополненный нулями слева до исходной длины; маска карты → BIN сохраняется, последние 4 цифры → `0000` (во всех формах `******`, `***`).
- Суммы, даты, названия магазинов, реквизиты банка не меняются.
- Координаты — pt, округление до 0.01. Допуск круговой поездки — 0.5 pt, тексты совпадают один к одному и в том же порядке.
- Метаданные синтетического PDF: Title/Author/Subject/Keywords пустые, Creator и Producer = `bank-statement-fixtures`.
- Зависимости только в devDependencies: `pdfjs-dist`, `pdf-lib`, `@pdf-lib/fontkit`.
- Jest-тестов для скрипта нет (решение спеки); проверки встроены в скрипт.
- Файлы фикстур называются по периоду: `YYYY-MM-DD_YYYY-MM-DD.json` / `.pdf`.

## Review Focus

1. Номер счёта разорван переносом описания или встречается частью длинной строки — проверка утечек ищет и фрагменты счёта длиной ≥6 цифр (Task 2, шаг 3).
2. Во второй выгрузке нет раздела `#Cardul` или карт несколько — карты 0..n, все маски заменяются; отсутствие Client / счёта / IBAN — понятная ошибка, а не тихий пропуск (Task 2, шаг 2).
3. Токен ФИО совпал с названием магазина — скрипт падает с номером страницы и элемента, не печатая само значение (Task 2, шаг 3).
4. Символ, которого нет в шрифте, — ошибка с кодом символа и местом, а не падение pdf-lib без контекста (Task 3, шаг 2).
5. Папка вывода не существует — создаётся; существующие файлы перезаписываются (регенерация фикстур) (Task 3, шаг 4).

---

### Task 1: Зависимости, шрифты, извлечение текста

**Files:**
- Modify: `package.json` (devDependencies, скрипт `"fixtures:bank-statement": "ts-node -r tsconfig-paths/register scripts/bank-statement-fixtures.ts"`)
- Create: `scripts/bank-statement-fixtures/types.ts`, `scripts/bank-statement-fixtures/extract.ts`, `scripts/bank-statement-fixtures.ts`
- Create: `test/fixtures/bank-statements/fonts/LiberationSans-Regular.ttf`, `LiberationSans-Bold.ttf`, `LICENSE` (копии из `/usr/share/fonts/truetype/liberation/` и текст OFL из `/usr/share/doc/fonts-liberation/`)

**Interfaces:**
- Produces:
  - `interface FixtureItem { s: string; x: number; y: number; w: number; h: number; f: number }` (x, y — `transform[4]`, `transform[5]`; h — `height`; f — индекс в `fonts`)
  - `interface FixturePage { width: number; height: number; items: FixtureItem[] }`
  - `interface FixtureFont { bold: boolean }`
  - `interface StatementFixture { source: { bank: 'maib'; format: 'pdf'; period: string }; fonts: FixtureFont[]; pages: FixturePage[] }` (`period` = `YYYY-MM-DD..YYYY-MM-DD`)
  - `extractPdf(data: Uint8Array): Promise<{ fonts: FixtureFont[]; pages: FixturePage[] }>` в `extract.ts`
  - `periodOf(pages: FixturePage[]): string` — из строки шапки `DD.MM.YYYY - DD.MM.YYYY`; нет строки → `Error('statement period not found')`

- [ ] **Step 1:** `npm i -D pdfjs-dist pdf-lib @pdf-lib/fontkit`; скопировать шрифты и лицензию.
- [ ] **Step 2:** Реализовать `extractPdf`: элементы с пустым `s.trim()` отбрасываются, `s` хранится как есть. Шрифт: индекс по порядку первой встречи `fontName`; `bold` — по имени шрифта из `page.commonObjs` (после `getOperatorList()`), содержит `Bold`; если имя недоступно — `false`.
- [ ] **Step 3:** CLI `scripts/bank-statement-fixtures.ts <pdf> <outBase>` на этом шаге только печатает `pages N, items M, period P` и ничего не пишет.
- [ ] **Step 4: Проверка.** `npm run fixtures:bank-statement -- "../../testdata/Выписка_со_счета_2026_06_01_2026_11_30_2F6EC9E3_3879_45D2_861F_451FE6EEC2FA.pdf" /tmp/x` → `pages 12, items 3284, period 2026-06-01..2026-11-30`; хотя бы один шрифт `bold: true` (заголовки «#Cont», «Sumar»). Если `import()` не работает под ts-node — сделать CLI `.mts`/`node --import` (решение исполнителя), обновить npm-скрипт.
- [ ] **Step 5:** `npm run lint:check && npm run knip` чистые; commit `chore(bank-import): extract text items from statement PDFs (HAN-64)`.

### Task 2: Поиск личных данных, замена, проверка утечек

**Files:**
- Create: `scripts/bank-statement-fixtures/anonymize.ts`
- Modify: `scripts/bank-statement-fixtures.ts`

**Interfaces:**
- Consumes: `FixturePage`, `StatementFixture` (Task 1)
- Produces:
  - `interface Secrets { fullName: string; shortName: string; account: string; iban: string; cards: string[] }` (`cards` — 0..n значений из строк `#Cardul`)
  - `findSecrets(pages: FixturePage[]): Secrets` — значения справа от «Client:», «Număr cont:», «Cod IBAN:» (ближайший элемент на той же y ±1 pt правее метки), `shortName` и счёт из строки `#Cont`, маски из строк `#Cardul`. Нет Client / счёта / IBAN → `Error('header label not found: <метка>')`.
  - `anonymize(pages: FixturePage[], secrets: Secrets): FixturePage[]` — новые страницы, исходные не мутируются; замены по Global Constraints, внутри любой строки элемента; маски карт — по последним 4 цифрам после `*{3,}`.
  - `findLeaks(pages: FixturePage[], secrets: Secrets): string[]` — сообщения вида `page 3 item 41: <тип утечки>`, без самих значений. Ищет: токены ФИО длиной ≥3 (без учёта регистра); счёт и его фрагменты ≥6 цифр; IBAN целиком; `\*{3,}<последние 4 цифры карты>`; любые `[A-Z]{2}\d{2}[A-Z0-9]{10,30}`, кроме фиктивного IBAN; любые `\d{13,19}`.

- [ ] **Step 1:** Реализовать `findSecrets`; CLI печатает только **длины** найденных значений и число карт (не сами значения).
- [ ] **Step 2: Проверка.** Запуск на реальном PDF → длины ФИО, счёта (11), IBAN (24), `cards: 1`. Временно удалить из копии страниц элемент «Client:» (в отладочном прогоне) → ошибка `header label not found: Client:`.
- [ ] **Step 3:** Реализовать `anonymize` и `findLeaks`. CLI: `findLeaks(anonymize(...))` не пуст → вывести сообщения, `process.exit(1)`; `findLeaks(исходные)` обязан быть не пуст (санити-проверка, что детектор работает), иначе тоже ошибка.
- [ ] **Step 4:** CLI пишет `<outBase>.json` (`JSON.stringify(fixture, null, 0)` — по одному элементу на строку не нужно; решение исполнителя о форматировании, но файл детерминирован).
- [ ] **Step 5: Проверка.** Запуск → JSON создан. Ручная перекрёстная проверка: значения из `pdftotext -l 1 <реальный PDF> - | grep -E "Client|cont:|IBAN|#Cont|#Cardul"` поискать `grep -ri` в `<outBase>.json` (и последние 4 цифры карты) → пусто; `grep -c "ION POPESCU"` ≥ 1; `grep -c "0000"` в масках > 0. Значения в терминал не копировать в файлы.
- [ ] **Step 6:** lint/knip; commit `chore(bank-import): anonymize statement fixtures by header values (HAN-64)`.

### Task 3: Синтетический PDF и круговая поездка

**Files:**
- Create: `scripts/bank-statement-fixtures/render.ts`
- Modify: `scripts/bank-statement-fixtures.ts`

**Interfaces:**
- Consumes: `StatementFixture`, `extractPdf` (Task 1)
- Produces:
  - `renderPdf(fixture: StatementFixture, fontsDir: string): Promise<Uint8Array>` — страницы `width×height`, каждый элемент `drawText(s, { x, y, size: h, font })`, шрифт Regular/Bold по `fonts[f].bold`, `embedFont(..., { subset: true })`, метаданные по Global Constraints.
  - `compareRoundTrip(expected: FixturePage[], actual: FixturePage[], tolerancePt: number): string[]` — сообщения `page P item I: text|x|y differs`; разное число страниц/элементов — сообщение с числами.

- [ ] **Step 1:** Реализовать `renderPdf`; перед `drawText` проверить, что шрифт кодирует все символы строки, иначе `Error('glyph U+XXXX missing at page P item I')`.
- [ ] **Step 2:** CLI: после `anonymize` → `renderPdf` → `extractPdf(rendered)` → `compareRoundTrip(anonymized, reExtracted.pages, 0.5)`; не пусто → вывести, `exit(1)`, ничего не писать. Запись JSON и PDF — только после всех проверок; папка вывода создаётся (`mkdir -p`).
- [ ] **Step 3: Проверка.** `npm run fixtures:bank-statement -- <реальный PDF> test/fixtures/bank-statements/maib/2026-06-01_2026-11-30` → оба файла; `pdfinfo` синтетического: Pages 12, Producer `bank-statement-fixtures`; `pdftotext -layout` синтетического визуально совпадает по колонкам с исходным (страницы 1 и 3); повторить шаг 5 Task 2 на `.pdf`.
- [ ] **Step 4: Проверка.** Повторный запуск в ту же папку перезаписывает файлы, `git diff` по JSON пуст (детерминированность); по PDF допустим diff только из-за дат в метаданных — если есть, зафиксировать `creationDate`/`modDate` константой.
- [ ] **Step 5:** lint/knip; commit фикстур и кода `chore(bank-import): synthetic maib statement fixture (HAN-64)`.

### Task 4: README

**Files:**
- Create: `test/fixtures/bank-statements/README.md` — назначение; команда генерации; правила приватности (что заменяется, что остаётся, настоящий PDF вне репо); чек-лист ручной проверки (команда из Task 2 шаг 5).
- Create: `test/fixtures/bank-statements/maib/README.md` — раздел спеки «Что выяснено по выписке maib» в виде справки для парсера: метки шапки, колонки и их x-координаты на странице (из JSON), формат дат и чисел, разделы `#Cont` / `#Cardul`, перенос описаний, валютные строки, комиссия банкомата, возврат, отсутствие id/MCC, итоги для сверки (с числами итогов первой выгрузки и проверкой, что сумма строк ieșiri/intrări/comision им равна — посчитать по JSON разово, результат вписать).

- [ ] **Step 1:** Написать оба README; посчитать суммы ieșiri / intrări / comision по фикстуре и сверить с «Sumar» (ожидается 266 046.57 / 266 043.65 / 5.00).
- [ ] **Step 2:** commit `docs(bank-import): describe maib statement format (HAN-64)`.

### Task 5: Вторая выгрузка и выводы (ждёт файл от владельца)

**Files:**
- Create: `test/fixtures/bank-statements/maib/<период2>.json` / `.pdf`
- Modify: `test/fixtures/bank-statements/maib/README.md` (раздел «Сравнение выгрузок»)

- [ ] **Step 1:** Сгенерировать фикстуру второй выгрузки той же командой.
- [ ] **Step 2:** Сравнить строки в пересечении периодов (по JSON, разово, скрипт не нужен): число строк по дням, порядок одинаковых строк одного дня, совпадение описаний и дат проводки, строки «в обработке» (Total în procesare ≠ 0).
- [ ] **Step 3:** Вписать результаты и вывод для HAN-67 (включать ли описание в отпечаток) в README; commit `docs(bank-import): compare overlapping maib statements (HAN-64)`.
- [ ] **Step 4:** Комментарий в HAN-67 с выводом; PR в `dev` с `Fixes HAN-64`.
