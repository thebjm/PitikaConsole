# WinRM: Windows services without OpenSSH

A **WinRM** connection opens the same **Windows services** panel as an SSH connection to a Windows
machine: list, search and filter, details, Start / Stop / Restart behind a confirm dialog, and a
live tail of Service Control Manager events (`Get-WinEvent`). PitikaConsole talks WS-Management
itself (in-house client in `apps/server/src/winrm`, no extra dependency) and runs fixed PowerShell
scripts in a WinRS shell.

> **Status:** tested only against an in-process fake WinRM server (NTLM over sealed HTTP, NTLM and
> Basic over HTTPS, channel binding, streaming, clean-up). The NTLM maths is checked against the
> Microsoft MS-NLMP test vectors. It has **not yet been run against real Windows** at the time of
> writing: please report what you see.

## What is supported

|               |                                                                                                                                               |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Transport     | **HTTPS on 5986** (default) or **HTTP on 5985 with NTLM encryption** (every message sealed with the NTLM session key; refused if it can't be) |
| Sign-in       | **NTLM** (NTLMv2; local or domain accounts) or **Basic** (local accounts, HTTPS only)                                                         |
| Certificate   | System CAs, or paste the listener's certificate / its CA, or tick "Ignore certificate errors"                                                 |
| Not supported | Kerberos, CredSSP, certificate (client-cert) auth, HTTP without encryption, Basic over HTTP                                                   |

The credential must be a **password** credential. User name forms: `COMPUTER\user` or `.\user`
(local account), `DOMAIN\user`, or `user@domain.local`.

## Windows setup (run in an elevated PowerShell)

### 1. Turn on WinRM

```powershell
Enable-PSRemoting -Force
```

This starts the WinRM service, creates the HTTP listener on 5985 and opens the firewall for it
(on Domain/Private networks). If the network is marked **Public**, either change it to Private
(`Set-NetConnectionProfile -NetworkCategory Private`) or add `-SkipNetworkProfileCheck`.

### 2. Add an HTTPS listener (recommended)

```powershell
$name = $env:COMPUTERNAME
$ip   = "192.168.77.20"          # the address you put in PitikaConsole as the device host
# The IP must be an "IP Address" entry (not a DNS name) for certificate checks by IP to pass.
$cert = New-SelfSignedCertificate -Subject "CN=$name" `
          -TextExtension @("2.5.29.17={text}DNS=$name&IPAddress=$ip") `
          -CertStoreLocation Cert:\LocalMachine\My -KeyExportPolicy NonExportable `
          -NotAfter (Get-Date).AddYears(5)
winrm create winrm/config/Listener?Address=*+Transport=HTTPS "@{Hostname=`"$name`";CertificateThumbprint=`"$($cert.Thumbprint)`"}"
New-NetFirewallRule -DisplayName "WinRM HTTPS (5986)" -Direction Inbound -Protocol TCP `
  -LocalPort 5986 -Action Allow -Profile Domain,Private
# Export the certificate (public part only) to paste into PitikaConsole:
Export-Certificate -Cert $cert -FilePath "$env:USERPROFILE\Desktop\winrm.cer" -Type CERT
certutil -encode "$env:USERPROFILE\Desktop\winrm.cer" "$env:USERPROFILE\Desktop\winrm.pem"
```

Open `winrm.pem` in Notepad and paste its contents into **Edit device → WinRM → Listener
certificate or its CA**. (Or tick **Ignore certificate errors** for a quick lab test.)

Check the listeners with `winrm enumerate winrm/config/listener`.

If you already have a certificate from your own CA whose name matches the host, use its thumbprint
instead and paste the CA certificate.

### 3. Pick the account

- **Domain account** in the local Administrators group: works with NTLM as is (`DOMAIN\user`).
- **Local administrator account** (not the built-in `Administrator`): Windows' UAC remote
  restrictions give remote logons a filtered token, and WinRM answers **Access is denied**. Allow
  full tokens for local admins over the network (this is a security trade-off, so only on machines
  you manage):

  ```powershell
  New-ItemProperty -Path HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System `
    -Name LocalAccountTokenFilterPolicy -Value 1 -PropertyType DWord -Force
  ```

- The built-in `Administrator` account is not filtered (if it is enabled).
- A non-admin user can be added to **Remote Management Users** to sign in, but Windows only lets
  admins start/stop most services, so actions will be refused.

### 4. Optional: Basic authentication (HTTPS only)

Basic is off by default on Windows and only works with **local** accounts:

```powershell
Set-Item WSMan:\localhost\Service\Auth\Basic $true
```

PitikaConsole refuses Basic over HTTP. NTLM is preferred.

### 5. Plain HTTP (5985) only if you must

`Enable-PSRemoting` already listens on 5985. Keep Windows' default `AllowUnencrypted = false`:
PitikaConsole encrypts every message with NTLM sealing, which is what Windows expects. Choose
**Transport → HTTP, NTLM-encrypted (port 5985)** in PitikaConsole.

## PitikaConsole setup

1. **Vault → Credentials:** add a password credential, user name e.g. `WINPC\admin`.
2. **Edit device** (OS type Windows) → **Add connection** → protocol **WinRM**:
   - Port: leave empty (5986, or 5985 with HTTP), pick the credential.
   - Transport HTTPS, Sign-in NTLM, paste the listener certificate (or tick ignore).
3. **Save**, then press **Test WinRM connection**: it should show
   `WINPC · Microsoft Windows … · PowerShell 5.1… · N services`.
4. Click the device → **Windows services (WinRM)**.

## Troubleshooting

| Message                                 | Likely cause                                                                |
| --------------------------------------- | --------------------------------------------------------------------------- |
| Could not connect                       | WinRM not running, wrong port, firewall (5986 rule, network profile Public) |
| Certificate not trusted / name mismatch | Paste the listener certificate, or the cert lacks the IP/name you used      |
| Wrong user name or password             | Credential, or `COMPUTER\` / `DOMAIN\` prefix missing                       |
| Access is denied                        | Not an admin, or a local admin without `LocalAccountTokenFilterPolicy`      |
| Basic needs HTTPS                       | Basic was chosen on a 5985 connection                                       |

Everything PitikaConsole does is audited (`service.test`, `service.start/stop/restart`,
`service.logs`, protocol `winrm`); passwords are never logged. Viewers can only list and read
status; device-access allocation applies as for every other connection.
