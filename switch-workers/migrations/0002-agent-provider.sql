-- Migration 0002: multi-provider agents.
ALTER TABLE agents ADD COLUMN provider TEXT NOT NULL DEFAULT 'workers-ai';
