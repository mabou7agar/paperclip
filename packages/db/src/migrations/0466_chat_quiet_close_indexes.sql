-- Quiet chats close silently after the channel's minutes. The periodic sweep
-- reads active conversations by their last activity, and the latest chat
-- message of each candidate conversation.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "chat_conversations_quiet_close_idx" ON "chat_conversations" USING btree ("last_activity_at") WHERE "chat_conversations"."state" = 'active';--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "chat_message_links_conversation_created_idx" ON "chat_message_links" USING btree ("conversation_id","created_at");
