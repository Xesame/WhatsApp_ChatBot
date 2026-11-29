CREATE TABLE "english_names" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "english_names_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"name_normalized" text NOT NULL,
	"found" boolean NOT NULL,
	"english_name" text,
	"model" text NOT NULL,
	"prompt_version" text NOT NULL,
	"provider" text NOT NULL,
	"sources" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"unusable" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "english_names_kind_check" CHECK ("english_names"."kind" in ('city', 'developer', 'project')),
	CONSTRAINT "english_names_provider_check" CHECK ("english_names"."provider" in ('gemini', 'groq'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "english_names_kind_name_key" ON "english_names" USING btree ("kind","name_normalized");