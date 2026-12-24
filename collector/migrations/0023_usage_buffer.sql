-- Usage evidence moves to the workspace's Durable Object; D1 keeps daily totals.
-- Apply before deploying the matching Worker. The previous Worker then fails usage
-- uploads, which reporters keep and retry, so no record lands here after the copy starts.
CREATE TRIGGER usage_moved BEFORE INSERT ON usage_records BEGIN
 SELECT RAISE(ABORT,'usage evidence moved to the durable object');
END;
-- Totals now arrive as absolute values. Repricing the old evidence must not change them.
DROP TRIGGER usage_reprice;
