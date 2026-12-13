CREATE TABLE "error_events" (
	"fingerprint" varchar(64) PRIMARY KEY NOT NULL,
	"event" text NOT NULL,
	"error_name" text NOT NULL,
	"error_code" text,
	"method" text,
	"route" text,
	"sample" jsonb NOT NULL,
	"occurrences" integer DEFAULT 1 NOT NULL,
	"last_request_id" text,
	"last_user_id" text,
	"last_client_route" text,
	"first_seen" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "error_events" ADD CONSTRAINT "error_events_last_user_id_user_id_fk" FOREIGN KEY ("last_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "error_events_last_seen_index" ON "error_events" USING btree ("last_seen" DESC NULLS LAST);