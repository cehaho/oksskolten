-- Clips are deliberate saves: a hidden theme must not hide them (syncHiddenThemes
-- now skips the clip feed). This restores the clips that were hidden by a
-- theme before that rule existed.
UPDATE articles SET filtered_at = NULL, hidden_by_theme = NULL
WHERE hidden_by_theme IS NOT NULL
  AND feed_id IN (SELECT id FROM feeds WHERE type = 'clip');
