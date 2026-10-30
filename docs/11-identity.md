# Идентификация

Сервис `identity` — единственный владелец пользователей, привязок провайдеров,
сессий, организаций и ролей. Реализация — [better-auth](https://better-auth.com)
как библиотека внутри сервиса (решение D1 в [00-decisions.md](00-decisions.md)).

## Модель данных

better-auth создаёт `user`, `account`, `session`, `verification`; плагин
`organization` добавляет `organization`, `member`, `invitation`; плагин
`@better-auth/api-key` — таблицу ключей.

```
users(id, email, name, email_verified, created_at, ...)

accounts(id, user_id, provider, provider_uid, email, raw_json, created_at)
    -- уникально (provider, provider_uid)
    -- у одного user их несколько: google + github на одного человека

sessions(id, token, user_id, active_organization_id, expires_at, created_at, ip, user_agent)

organizations(id, name, slug, created_at)

memberships(id, user_id, org_id, role, created_at)
    -- уникально (user_id, org_id)
    -- role: свободная строка, смысл задаёт политика

invitations(id, org_id, email, role, token, expires_at, accepted_at, invited_by)

api_keys(id, owner_user_id, org_id, name, hash, prefix, permissions,
         expires_at, last_used_at, revoked_at)
```

**Главное различие:** сессия не привязана к провайдеру. Провайдер — свойство
привязки аккаунта, а не входа. Иначе второй провайдер к тому же пользователю не
прилепить, а попросят сразу.

## Потоки

**Вход.** Браузер → `/auth/sign-in/:provider` → редирект к провайдеру → callback →
сессия (httpOnly cookie) → редирект на фронт.

**Привязка второго провайдера.** Авторизованный пользователь → `/auth/link/:provider`
→ callback → новый `account` на того же `user`. При совпадении email с
существующим пользователем — не автоматическое слияние, а подтверждение: иначе
захват аккаунта по email.

**Создание организации.** Один `BEGIN`: `organizations` + `memberships` владельца с
ролью владельца. Никаких вторых систем — это следствие D3.

**Приглашение.** Пишется `invitations` + запись в outbox; `worker` отправляет
письмо. Принятие: проверка токена и срока → `memberships` → приглашение помечается
принятым. Приглашение на уже существующего пользователя не создаёт второго.

**Переключение организации.** Меняет `sessions.active_organization_id` и влияет на
следующий access-токен. См. [13-tokens.md](13-tokens.md).

## Что отдаёт наружу

1. `GET /.well-known/jwks.json` — публичные ключи подписи JWT.
2. `POST /auth/token` — access JWT для текущей сессии (клеймы в
   [13-tokens.md](13-tokens.md)).
3. `POST /internal/introspect` — проверка API-ключа: возвращает `user_id`, `org_id`,
   `role`, `permissions`, срок. Внутренний, наружу не публикуется.
4. Внутренний API для доменных операций, которому нужен `identity` (например,
   проверка, что организация существует).

Наружу **никогда** не уезжают: сессии, хэши API-ключей, `raw_json` провайдеров,
приватный ключ подписи.

## Seed API (только для тестов)

Создание пользователя/организации/роли в обход UI — внутренние эндпоинты,
включаемые только в тестовом профиле и защищённые отдельным секретом. Жёсткое
правило: seed вызывает те же доменные функции, что и публичные эндпоинты, а не
пишет SQL. Подробности — [20-testing.md](20-testing.md).

## Инварианты

1. Один `user` — много `account`. Уникальность `(provider, provider_uid)`.
2. Сессия не знает про провайдера.
3. `memberships.role` — строка; списка допустимых ролей в identity нет.
4. Ни один пермит не хранится в identity. Права — только в политике
   ([12-policy.md](12-policy.md)).
5. Приватный ключ подписи JWT живёт только здесь.
6. Слияние аккаунтов по email — только с подтверждением.

## Открыто

- структура ролей: строка или ссылка на справочник, которым владеет политика
  ([90-open-questions.md](90-open-questions.md));
- что делать при удалении пользователя, у которого есть организации.

См. [13-tokens.md](13-tokens.md), [16-reports.md](16-reports.md),
[20-testing.md](20-testing.md).
