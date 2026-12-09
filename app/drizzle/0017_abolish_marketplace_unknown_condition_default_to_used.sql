UPDATE findings SET condition = 'new', is_marketplace = 1 WHERE condition = 'marketplace' AND (title LIKE '%新品%' OR title LIKE '%未使用%' OR title LIKE '%未開封%' OR points_note LIKE '%新品%' OR points_note LIKE '%未使用%' OR points_note LIKE '%未開封%');
--> statement-breakpoint
UPDATE findings SET condition = 'used', is_marketplace = 1 WHERE condition = 'marketplace';
--> statement-breakpoint
UPDATE findings SET condition = 'new' WHERE condition = 'unknown' AND is_marketplace = 1 AND (title LIKE '%新品%' OR title LIKE '%未使用%' OR title LIKE '%未開封%' OR points_note LIKE '%新品%' OR points_note LIKE '%未使用%' OR points_note LIKE '%未開封%');
--> statement-breakpoint
UPDATE findings SET condition = 'used' WHERE condition = 'unknown' AND is_marketplace = 1;
--> statement-breakpoint
UPDATE findings SET points_note = REPLACE(points_note, '状態は判別できませんでした（フリマ／オークション区分に表示）', '新品と判断できる根拠がないため中古として表示') WHERE points_note LIKE '%状態は判別できませんでした（フリマ／オークション区分に表示）%';
--> statement-breakpoint
UPDATE offers SET condition = 'new', is_marketplace = 1 WHERE condition = 'marketplace' AND (note LIKE '%新品%' OR note LIKE '%未使用%' OR note LIKE '%未開封%');
--> statement-breakpoint
UPDATE offers SET condition = 'used', is_marketplace = 1 WHERE condition = 'marketplace';
--> statement-breakpoint
UPDATE offers SET note = REPLACE(note, '状態は判別できませんでした（フリマ／オークション区分に表示）', '新品と判断できる根拠がないため中古として表示') WHERE note LIKE '%状態は判別できませんでした（フリマ／オークション区分に表示）%';
--> statement-breakpoint
UPDATE findings SET points_note = REPLACE(REPLACE(REPLACE(REPLACE(points_note, 'オークション／フリマ', 'フリマ'), 'フリマ／オークション', 'フリマ'), 'オークション/フリマ', 'フリマ'), 'フリマ/オークション', 'フリマ') WHERE points_note LIKE '%オークション%';
--> statement-breakpoint
UPDATE offers SET note = REPLACE(REPLACE(REPLACE(REPLACE(note, 'オークション／フリマ', 'フリマ'), 'フリマ／オークション', 'フリマ'), 'オークション/フリマ', 'フリマ'), 'フリマ/オークション', 'フリマ') WHERE note LIKE '%オークション%';
