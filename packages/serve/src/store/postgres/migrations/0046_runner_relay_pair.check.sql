-- Report the repair without exposing runner addresses or changing presence.
SELECT 'runner relay host and port must both be set or both be null. Repair incomplete rows before retrying.' AS refusal
FROM runners
WHERE (host IS NULL) <> (port IS NULL)
LIMIT 1;
