# Установка кабинета на новый сервер

**Действующий сервер FirstByte** обновляется по [инструкции для Windows](docs/DEPLOY_UPDATES.md). Для возврата к предыдущему выпуску см. [восстановление](docs/rebuild/RELEASE_AND_RECOVERY.md). Режим `--bootstrap` предназначен только для первичной установки.

## 1. Подготовить сервер

Для отдельного VPS подойдёт Ubuntu 24.04 с Python 3.12. Подготовьте SSH-доступ с правами администратора. При первом подключении сверьте отпечаток ключа с консолью хостинга. Проверьте доступность HTTP и HTTPS для выпуска сертификата и подключение к Telegram с сервера.

Если используете свой домен, заранее направьте его A-запись на адрес VPS. Без параметра `--domain` установщик формирует имя вида `lk.1-2-3-4.sslip.io` из публичного IPv4. Приложение использует каталог `/opt/bratstvo`, отдельного пользователя `bratstvo`, PostgreSQL, nginx и службы systemd.

## 2. Запустить установку из Windows

В чистой копии проверенного коммита откройте PowerShell. Команда с `--dry-run` собирает архив локально. Вторая команда отправляет его на новый сервер. Для собственного домена передайте `--domain` с тем же значением в обе команды.

```powershell
$server = Read-Host "Логин и адрес нового сервера в формате user@host"
$email = Read-Host "Почта для сертификата"
.\.venv\Scripts\python.exe deploy\update_vps.py $server --bootstrap --email $email --dry-run
if ($LASTEXITCODE -ne 0) { throw "Сборка не прошла" }
.\.venv\Scripts\python.exe deploy\update_vps.py $server --bootstrap --email $email
```

[Установщик](deploy/setup_server.sh) подготовит зависимости, серверные каталоги и базу. При отсутствии ключа или токена он остановится на этапе [начальной конфигурации](deploy/initial_config.py).

## 3. Завершить начальную конфигурацию

На сервере откройте `sudoedit /run/bratstvo-bootstrap/runtime.env`. Впишите `BOT_TOKEN` и идентификаторы начальных администраторов в `SUPERUSER_TELEGRAM_IDS`. Доставьте отдельно сохранённый ключ данных в `/run/bratstvo-keys/data-keyring.json`. Оба файла должны принадлежать root и иметь права `0600`. Учитывайте, что содержимое `/run` временное. [Хранение ключей и восстановление доступа после перезагрузки](docs/DATA_ENCRYPTION.md).

Продолжите установку **на сервере** с тем же адресом почты и доменом. Если домен выбрал установщик, опустите аргумент `--domain`.

```sh
sudo bash /opt/bratstvo/deploy/setup_server.sh --email owner@example.org --domain cabinet.example.org
```

Серверный файл конфигурации формирует установщик. Локальный `.env` и учебный `DEV_TELEGRAM_ID` на рабочий сервер не переносятся.

## 4. Проверить доступность

Проверьте службы, готовность API и версию по публичному адресу установленного кабинета.

```sh
systemctl is-active bratstvo-bot bratstvo-api bratstvo-api.socket nginx postgresql
curl --fail --show-error https://cabinet.example.org/readyz
curl --fail --show-error https://cabinet.example.org/webapp-version
```

Службы должны быть активны, оба запроса должны вернуть HTTP 200. Проверьте адрес и версию в меню бота, затем откройте кабинет в Telegram.

## 5. Завести регионы и назначить роли

```bash
ssh ЛОГИН@IP_СЕРВЕРА "cd /opt/bratstvo && sudo -u bratstvo .venv/bin/python -m scripts.admin region-add 'Москва'"
```

Управленческая роль (`leader`/`coordinator`/`federal`/`cell_leader`) назначается
только человеку, который уже сам прошёл саморегистрацию в боте по ссылке региона
(`Region.application_code` — печатается при создании региона, отдайте её будущему
руководителю). Найдите его id и назначьте роль:

```bash
ssh ЛОГИН@IP_СЕРВЕРА "cd /opt/bratstvo && sudo -u bratstvo .venv/bin/python -m scripts.admin members-search 'Иванов' --region 'Москва'"
```

```bash
ssh ЛОГИН@IP_СЕРВЕРА "cd /opt/bratstvo && sudo -u bratstvo .venv/bin/python -m scripts.admin user-add --member-id 1 --role leader --region 'Москва'"
```

## 6. Установить следующий выпуск

Используйте [штатное обновление](docs/DEPLOY_UPDATES.md). После завершения первичной установки повторный запуск `setup_server.sh` для действующего кабинета блокируется.

## 7. Проверить резервирование

Установщик уже включает [bratstvo-backup.timer](deploy/bratstvo-backup.timer). Он запускает резервирование в 03:30 по времени сервера. Дополнительное задание cron продублирует этот запуск.

```sh
systemctl list-timers bratstvo-backup.timer bratstvo-monitor.timer
systemctl status bratstvo-backup.service --no-pager
```

Перед восстановлением проверьте подпись архива и подготовьте отдельную базу для пробного восстановления. Храните ключ резервных копий и ключи данных отдельно от архивов. См. [проверку подлинности и копию вне VPS](docs/FREE_SECURITY_OPERATIONS.md) и [порядок восстановления](docs/rebuild/RELEASE_AND_RECOVERY.md).

## 8. Если что-то не работает

| Симптом | Куда смотреть |
|---|---|
| Бот молчит | `journalctl -u bratstvo-bot -n 50` — пустой `BOT_TOKEN` или сеть до Telegram |
| Кабинет не открывается | `journalctl -u bratstvo-api -n 50`, `nginx -t`, `systemctl status nginx` |
| Telegram ругается на HTTPS | `certbot certificates` — сертификат выпущен? домен совпадает с `WEBAPP_URL`? |
| «Не удалось проверить подпись» | `WEBAPP_URL` в `.env` не совпадает с адресом, по которому открыт кабинет |
| В PDF квадраты вместо букв | `REPORT_FONT_PATH=/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf` |

Локальный `.env` на сервер не копируйте: `BOT_PROXY_URL` и адрес туннеля там
машинные, на сервере от них всё ломается. `deploy.ps1` его и не отправляет.
