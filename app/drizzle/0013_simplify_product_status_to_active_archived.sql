UPDATE products SET status = 'active' WHERE status IN ('considering', 'watching');
--> statement-breakpoint
UPDATE products SET status = 'archived' WHERE status = 'bought';
