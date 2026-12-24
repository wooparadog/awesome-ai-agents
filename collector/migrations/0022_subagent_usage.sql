-- Subagents often use another model. Their usage counts toward the run, but must not
-- replace the model shown for the session itself.
DROP TRIGGER observation_rollup;
CREATE TRIGGER observation_rollup AFTER INSERT ON usage_observations BEGIN
 INSERT INTO usage_rollups(workspace_id,run_id,day_start,agent,provider,model,rates,day_end,input,output,cache_read,cache_write_5m,cache_write_1h,records,incomplete) SELECT c.workspace_id,NEW.run_id,c.day_start,c.agent,c.provider,c.model,c.rates,c.day_end,c.input,c.output,c.cache_read,c.cache_write_5m,c.cache_write_1h,1,c.incomplete FROM usage_contributions c WHERE c.workspace_id=NEW.workspace_id AND c.id=NEW.usage_id ON CONFLICT(workspace_id,run_id,day_start,agent,provider,model,rates) DO UPDATE SET input=input+excluded.input,output=output+excluded.output,cache_read=cache_read+excluded.cache_read,cache_write_5m=cache_write_5m+excluded.cache_write_5m,cache_write_1h=cache_write_1h+excluded.cache_write_1h,records=records+excluded.records,incomplete=incomplete+excluded.incomplete;
 UPDATE session_runs SET usage_model=(SELECT model FROM usage_records WHERE workspace_id=NEW.workspace_id AND id=NEW.usage_id),
 usage_observed_at=(SELECT occurred_at FROM usage_records WHERE workspace_id=NEW.workspace_id AND id=NEW.usage_id)
 WHERE workspace_id=NEW.workspace_id AND id=NEW.run_id AND COALESCE(usage_observed_at,-1)<=(SELECT occurred_at FROM usage_records WHERE workspace_id=NEW.workspace_id AND id=NEW.usage_id AND counter_epoch!='subagents-v1');
END;
