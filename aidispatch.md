# Инструкция по работе с aidispatch — «indieai»

> Переносимая инструкция для внешних и внутренних ИИ-агентов (ПМ-агентов, Antigravity, Claude, Codex и исполнителей) по работе с проектом через **aidispatch**. Этот файл безопасно коммитить в Git — локальные адреса, порты и идентификаторы хранятся отдельно в `.aitodo/runtime.json`.

## Файлы управления проектом
- `GOALS.md` — цели, приоритеты и ограничения проекта.
- `aidispatch.md` — эта инструкция по работе с проектом через aidispatch.
- `.aitodo/` — локальная служебная папка (добавлена в `.gitignore`, не коммитится):
  - `.aitodo/runtime.json` — локальный файл обнаружения запущенного сервера (`url`, `projectId`, `projectName`, `goalsFile`, `updatedAt`);
  - `.aitodo/tasks/<taskId>/` — артефакты и результаты выполнения задач;
  - `.aitodo/worktrees/<taskId>` — изолированные `git worktree` для `code`-задач.

## Как найти запущенный aidispatch и `projectId`
1. Прочитайте `.aitodo/runtime.json` в корне проекта — в нём записаны актуальные `url` и `projectId`.
2. Если агент запущен внутри aidispatch или адрес передан через окружение, используйте `$AIDISPATCH_API_URL` или `$AITODO_API_URL`.
3. При необходимости найдите проект через `GET <url>/api/projects`, сопоставив рабочую папку проекта (`workspacePath`).

## Шпаргалка по REST API aidispatch
> Все пути ниже относительные — подставляйте `<url>` из `.aitodo/runtime.json` или `$AIDISPATCH_API_URL` / `$AITODO_API_URL`.

- `GET /api/tasks?projectId=<id>` — список задач проекта, статусы очереди и ошибки.
- `GET /api/inbox` — входящие запросы «Нужен ты» (вопросы, аппрувы, блокеры).
- `POST /api/tasks` — создать задачу. Основные поля: `projectId`, `title`, `description`, `taskType` (`code` | `general` | `human`), `status` (`ready` | `backlog`), `priority`, `effortOverride` (`low` | `medium` | `high`), `scope`, `dependsOn`.
- `POST /api/projects/<id>/tasks/bulk` — пакетная загрузка плана или графа задач (`tasks` или `markdown`).
- `PATCH /api/tasks/<taskId>` — обновить задачу (статус, приоритет, описание и др.).
- `POST /api/tasks/<taskId>/merge-worktree` — слить ветку `code`-задачи из её worktree.
- `GET /api/projects/<id>/goals` и `PUT /api/projects/<id>/goals` — прочитать или обновить файл целей.
- `POST /api/orchestrator/pause` и `POST /api/orchestrator/resume` — поставить оркестратор на паузу или возобновить работу.

## Правила работы агентов в aidispatch
- `code`-задачи выполняются в изолированном `git worktree` (`.aitodo/worktrees/<taskId>`) с обязательным прогоном проверок перед завершением.
- Артефакты не-code задач сохраняйте в `.aitodo/tasks/<taskId>/`.
- Запрещены необратимые внешние действия (деплой, письма, публикации, оплаты) и `git push --force` без явного подтверждения человека.
- Не вмешивайтесь вручную в каталог `.aitodo-data/` (БД и логи оркестратора) и не изменяйте чужие worktree (`.aitodo/worktrees/<otherTaskId>`).

## Заметки по проекту

<!-- Пользовательские заметки и договорённости по проекту. Эта секция сохраняется при обновлении aidispatch.md. -->

### Правило фиксации изменений в git
- После успешного выполнения `code`-задачи и зелёных проверок (`npm run build && npm run typecheck && npm test`) делай чистый локальный `git commit` с осмысленным сообщением (не оставляй результат в `untracked`/unstaged файлах).
- `git push` не выполнять — отправку на GitHub делает человек после проверки.
