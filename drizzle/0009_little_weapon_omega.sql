CREATE INDEX `task_runs_started_id_idx` ON `task_runs` (`started_at`,`id`);--> statement-breakpoint
CREATE INDEX `task_runs_status_task_idx` ON `task_runs` (`status`,`task_id`);--> statement-breakpoint
CREATE INDEX `tasks_dispatch_order_idx` ON `tasks` (`status`,"urgency" DESC,"importance" DESC,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `tasks_created_id_idx` ON `tasks` (`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `tasks_cwd_created_id_idx` ON `tasks` (`cwd`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `tasks_cwd_status_created_idx` ON `tasks` (`cwd`,`status`,`created_at`,`finished_at`,`started_at`,`id`);--> statement-breakpoint
CREATE INDEX `tasks_status_batch_idx` ON `tasks` (`status`,`batch_id`);