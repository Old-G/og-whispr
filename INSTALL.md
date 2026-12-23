# Установка OG Whispr — инструкция для Claude

Ты ставишь OG Whispr на компьютер пользователя (macOS или Windows). Делай всё сам. От человека нужны только ключ OpenAI, разрешения системы и ответы на вопросы из шага 2. Пиши ему коротко и простыми словами. Шаг готов, когда прошла его проверка.

## 1. Инструменты
Нужны Git и Node.js 22 или новее.
- macOS: `brew install git node`. Нет Homebrew — установщик с nodejs.org.
- Windows: `winget install Git.Git OpenJS.NodeJS.LTS`, затем новый терминал.

Скачай набор в постоянную папку: на неё будут ссылаться Claude и обновления.
```
git clone https://github.com/Old-G/og-whispr.git ~/og-whispr
cd ~/og-whispr
```
**Проверка:** `node bin/og-whispr.mjs` печатает список команд.

## 2. Профиль пользователя
Спроси одним сообщением:
1. Как тебя зовут (подставится в промпты)?
2. Какие названия и имена ты часто говоришь: проекты, сервисы, коллеги? Если у команды есть готовый файл словаря — путь к нему.
3. Только Windows: Alt+F, Alt+V и Alt+M перестанут открывать меню программ («Файл», «Вид»). Оставить или взять Control+Shift+F / V / M?
4. OpenWhispr уже стоит, и промпты в нём настроены под себя? Тогда оставить их?

Запиши ответы в `local/profile.json` (в git не попадает):
```json
{
  "userName": "Анна",
  "language": "ru",
  "glossary": ["Проекты: Acme, Atlas. Люди: Маша, Олег.", "/путь/к/словарю.txt"]
}
```
Если нужно, добавь `"hotkeys": { "dictation": "Control+Shift+V", "message": "Control+Shift+F", "meeting": "Control+Shift+M" }` и `"keepPrompts": true`.

**Проверка:** `node -e "JSON.parse(require('fs').readFileSync('local/profile.json','utf8'))"` без ошибок.

## 3. Установка
Если OpenWhispr уже запущен, спроси, не идёт ли запись встречи: приложение перезапустится. Предупреди: «Скачаю около 350 МБ. На Mac откроется окно "Универсальный доступ" — включи там OpenWhispr. Спросит микрофон — разреши».
```
node bin/og-whispr.mjs install --yes
```
Команда берёт официальную версию OpenWhispr, сверяет контрольную сумму и подпись, делает резервную копию прежней, накладывает правки и настройки. Дай ей до 10 минут.

**Проверка:** в конце нет блока `PROBLEMS`. Строка `NEXT: copy your OpenAI API key` — это следующий шаг.

## 4. Ключ OpenAI
Попроси: «Открой platform.openai.com/api-keys, создай ключ и скопируй его. В чат не вставляй. Скажи, когда скопировал». На счёте должны быть деньги: platform.openai.com/settings/organization/billing.
```
node bin/og-whispr.mjs key --yes
```
**Проверка:** `OpenAI key saved in the app`. Ключ проверен запросом к OpenAI, буфер очищен.

## 5. Claude
```
node bin/og-whispr.mjs claude
```
Ставит скиллы `og-whispr` (помощь) и `meeting-followup` (итоги встреч) и MCP-сервер `openwhispr`, который только читает записи. Чужие скиллы с такими именами команда не трогает.

**Проверка:** `claude mcp get openwhispr` показывает сервер.

## 6. Итоговая проверка
```
node bin/og-whispr.mjs verify --yes
```
**Проверка:** `patches: all applied` и `OK: settings, prompts, hotkeys, template, key, permissions`.

Попроси пользователя:
1. открыть заметки, нажать Option+V (Windows: Alt+V), сказать две фразы, нажать ещё раз — появился текст;
2. то же с Option+F (Alt+F) — получилось сообщение;
3. включить любое видео, нажать Option+M (Alt+M), поговорить минуту, нажать ещё раз — в расшифровке есть и голос, и видео. На Mac система спросит доступ к системному звуку, его нужно разрешить.

Затем расскажи о трёх кнопках по [docs/onboarding.md](docs/onboarding.md) и попроси перезапустить Claude Code, чтобы загрузились скиллы.

## Если не получилось
- `network error` — команда повторяет сама и докачивает файл. Не помогло — запусти её ещё раз.
- `anchor … found 0 times` — вышла версия OpenWhispr, под которую правки ещё не готовы. Поставь последнюю проверенную: `node bin/og-whispr.mjs install 1.12.7 --yes`.
- `did not open the setup channel` — macOS: «Конфиденциальность и безопасность» → «Всё равно открыть». Windows: проверь, не остановил ли программу антивирус. Затем `setup --yes`.
- `no OG Whispr patches or has older ones` — запусти `update --yes`.
- `not signed by the OpenWhispr vendor` — скачанный файл подписан не автором OpenWhispr. Не ставь его и скажи пользователю.
- `hotkey … was not registered` — клавишу заняла другая программа: выбери другую в `local/profile.json` и запусти `setup --yes`.
- Нужно вернуть как было — `rollback --yes`.
- Другое — скилл `og-whispr`, раздел «Если что-то не так».
