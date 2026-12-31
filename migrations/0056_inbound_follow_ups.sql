CREATE TABLE `inbound_follow_ups` (
	`inbound_id` text NOT NULL,
	`mailbox_id` text NOT NULL,
	`plan` text NOT NULL,
	`message_id` text,
	`thread_id` text,
	`done` text DEFAULT '[]' NOT NULL,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	PRIMARY KEY(`inbound_id`, `mailbox_id`),
	FOREIGN KEY (`inbound_id`) REFERENCES `inbound_messages`(`id`) ON UPDATE no action ON DELETE cascade
);
