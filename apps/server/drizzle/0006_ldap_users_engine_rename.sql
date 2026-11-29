-- LDAP / Active Directory users (source = 'ldap' have no usable local password).
ALTER TABLE `users` ADD `source` text DEFAULT 'local' NOT NULL;--> statement-breakpoint
ALTER TABLE `users` ADD `external_dn` text;--> statement-breakpoint
-- The RDP/VNC/Telnet recording format was renamed; existing files keep their stored file names.
UPDATE `session_recordings` SET `format` = 'remote' WHERE `format` = 'guac';
