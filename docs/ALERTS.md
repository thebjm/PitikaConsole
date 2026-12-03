# Service status, notifications and e-mail alerts

PitikaConsole checks every service of every device and tells you when one stops answering.

## Status dots

- Every connection of a device (SSH, RDP, VNC, Telnet, Web/HTTP/HTTPS, WinRM, Docker) is checked
  with a TCP connect to its host and port. Two connections on the same host and port are checked
  once.
- The check runs every `PITIKA_STATUS_INTERVAL_SECONDS` (default 30; `0` turns it off), each
  with a `PITIKA_STATUS_TIMEOUT_MS` time limit (default 3000).
- Each service gets a dot: green (online), red (offline), grey (not checked yet). They show in
  the sidebar under the device name, in the connect chooser and on the Devices page. Hover a dot
  for the port and response time.
- The device dot is green when every service answers, **amber** when some are down, red when all
  are down and grey when nothing has been checked yet.
- Dots always show the latest check, also for ignored alerts (the service name is struck
  through).

## Notifications (the bell)

- When a service stops answering `PITIKA_ALERT_CONFIRM_CHECKS` checks in a row (default 2, so
  about a minute with the default interval), an alert appears in the bell in the top bar. When
  it answers again for the same number of checks, a "back up" alert follows. A single missed
  check raises nothing.
- When every service of a device goes down together you get one alert for the device
  ("testPC is down") instead of one per service.
- Nothing is raised for what is already down when the server starts: the first check is the
  starting point.
- Everyone sees the alerts for the devices they can access (Users and access → device access).
  In-app alerts cannot be turned off.
- Click an alert to mark it read, or use **Mark all read**. Read/unread is per user.
- Alerts are kept for 30 days, at most the newest 1000.

## Ignore and resume

- **Ignore** on an alert stops all further alerts (in the bell and by e-mail) for that service,
  or for the whole device when the alert is about the whole device. It applies to everyone.
- Operators and admins can ignore alerts; viewers cannot.
- Only admins can turn alerts back on: User menu → **Alerts** lists every ignored service with
  who ignored it and when, and **Resume alerts** turns it back on.
- Both ignore and resume are written to the audit log (`alerts.ignore`, `alerts.resume`).

## E-mail alerts

- Off by default. An admin turns on **Send alerts by e-mail** on the Alerts page and picks the
  recipients: users that have an e-mail address on their account, and/or other addresses (for
  example a team mailbox), one per line.
- E-mail uses the server's SMTP settings (Settings → E-mail (SMTP)). Until those are set up, no
  e-mail is sent and the Alerts page says so; the in-app alerts still work.
- All alerts found in one check go out as **one** plain-text e-mail per recipient, e.g. subject
  `[PitikaConsole] testPC · RDP is down` or `[PitikaConsole] 3 alerts: testPC is down and 2
more`. E-mails contain the device and service names and the time only: no addresses,
  passwords or other secrets.
- The recipients get every alert, whatever device access their account has: the admin chose
  them on purpose.
- Changes to the e-mail settings are audited (`settings.alerts.update`).

## API

| Method and path                       | Who      | What                                             |
| ------------------------------------- | -------- | ------------------------------------------------ |
| `GET /api/v1/notifications`           | everyone | Newest 50 alerts you can see + unread count      |
| `POST /api/v1/notifications/read`     | everyone | `{ "ids": [...] }` or `{ "all": true }`          |
| `POST /api/v1/alerts/ignored`         | operator | `{ "deviceId", "connectionId" }` (null = device) |
| `GET /api/v1/alerts/ignored`          | admin    | Ignored alerts with who and when                 |
| `DELETE /api/v1/alerts/ignored/:id`   | admin    | Resume alerts                                    |
| `GET` / `PUT /api/v1/settings/alerts` | admin    | E-mail switch and recipients                     |

`GET /api/v1/devices/status` and the live `device.status` event now carry a `services` list
(one entry per connection) and the new `degraded` status; older clients that ignore them keep
working.

Data lives in three new tables (`notifications`, `notification_reads`, `alert_ignores`, migration
0012). Back up `pitikaconsole.db` before going back to an older version.
