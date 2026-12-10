# Security and privacy

Use trusted engine binaries and dedicated project folders. Codex uses a separate CODEX_HOME under local application data and manages its own credentials. In automatic mode a selected workspace uses Codex's workspace-write sandbox; edits within that sandbox can proceed without individual approval. Additional access requests are displayed and can be denied. No workspace uses read-only. The local inventory's exclusions do not restrict Codex.

Local/remote models can only request registered native skills, with writes and commands approved separately. File paths are checked, links blocked, existing files backed up, and concurrent changes checked. These safeguards are not a complete OS sandbox. Terminal commands execute with your Windows permissions and can access files outside the workspace or network; approval is explicit. Stop is not undo.

Remote URLs must be HTTP(S) and end in `/v1`. The application does not follow redirects. HTTP transmits context and credentials without encryption; use HTTPS or a trusted VPN. The provided sample endpoint is not contacted until user action. Remote access keys are held in memory only. Local llama-server binds only to loopback; install binaries from trusted sources. Never share secrets, personal data or confidential CAD information unless permitted by your organization.

Screenshots and attached data may be transmitted to the selected engine. Full screen captures can include notifications and unrelated windows. Inspect every preview before sending; disable capture inclusion or clear it when not needed. Local conversations and captures are persisted in local application data, not encrypted by Vectra. Clear attachments removes references, not stored capture files. Use an approved Git workspace and review diffs.
