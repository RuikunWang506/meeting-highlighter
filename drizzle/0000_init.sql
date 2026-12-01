CREATE TYPE "public"."flag_kind" AS ENUM('answer', 'do');--> statement-breakpoint
CREATE TYPE "public"."flag_status" AS ENUM('queued', 'running', 'done', 'failed');--> statement-breakpoint
CREATE TYPE "public"."meeting_status" AS ENUM('created', 'joining', 'live', 'ended', 'failed');--> statement-breakpoint
CREATE TABLE "flags" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"meeting_id" uuid NOT NULL,
	"utterance_ids" bigint[] DEFAULT '{}' NOT NULL,
	"window_start_ts" double precision,
	"window_end_ts" double precision,
	"created_by" text NOT NULL,
	"kind" "flag_kind" NOT NULL,
	"note" text,
	"status" "flag_status" DEFAULT 'queued' NOT NULL,
	"result" text,
	"model" text,
	"tokens_in" integer,
	"tokens_out" integer,
	"cached_tokens" integer,
	"latency_first_token_ms" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "meetings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"meeting_url" text NOT NULL,
	"recall_bot_id" text,
	"panel_token" text NOT NULL,
	"status" "meeting_status" DEFAULT 'created' NOT NULL,
	"project_context" text,
	"running_summary" text,
	"spend_cents" double precision DEFAULT 0 NOT NULL,
	"spend_cap_cents" integer DEFAULT 500 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	CONSTRAINT "meetings_recall_bot_id_unique" UNIQUE("recall_bot_id")
);
--> statement-breakpoint
CREATE TABLE "utterances" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "utterances_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"meeting_id" uuid NOT NULL,
	"recall_utterance_key" text NOT NULL,
	"speaker" text NOT NULL,
	"text" text NOT NULL,
	"start_ts" double precision NOT NULL,
	"end_ts" double precision NOT NULL,
	CONSTRAINT "utterances_recall_utterance_key_unique" UNIQUE("recall_utterance_key")
);
--> statement-breakpoint
ALTER TABLE "flags" ADD CONSTRAINT "flags_meeting_id_meetings_id_fk" FOREIGN KEY ("meeting_id") REFERENCES "public"."meetings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "utterances" ADD CONSTRAINT "utterances_meeting_id_meetings_id_fk" FOREIGN KEY ("meeting_id") REFERENCES "public"."meetings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "flags_meeting_created_idx" ON "flags" USING btree ("meeting_id","created_at");--> statement-breakpoint
CREATE INDEX "flags_status_idx" ON "flags" USING btree ("status");--> statement-breakpoint
CREATE INDEX "utterances_meeting_time_idx" ON "utterances" USING btree ("meeting_id","start_ts");