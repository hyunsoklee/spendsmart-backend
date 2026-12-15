-- 022: a savings target's own icon, shown on a dark tile. A target linked to
-- a category shows that category's icon instead; Flex shows the vault.
-- NULL: the neutral goal icon.
ALTER TABLE savings_targets ADD COLUMN icon varchar(30);
ALTER TABLE savings_targets ADD CONSTRAINT savings_targets_icon_name
  CHECK (icon IS NULL OR icon ~ '^[a-z][a-z-]{0,29}$');
