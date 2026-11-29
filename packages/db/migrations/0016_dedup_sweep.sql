CREATE TABLE "duplicate_candidates" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "duplicate_candidates_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"unit_low_id" bigint NOT NULL,
	"unit_high_id" bigint NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"reason" text NOT NULL,
	"found_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_at" timestamp with time zone,
	CONSTRAINT "duplicate_candidates_order" CHECK ("duplicate_candidates"."unit_low_id" < "duplicate_candidates"."unit_high_id"),
	CONSTRAINT "duplicate_candidates_status_check" CHECK ("duplicate_candidates"."status" in ('pending', 'merged', 'dismissed'))
);
--> statement-breakpoint
ALTER TABLE "units" DROP CONSTRAINT "units_status_check";--> statement-breakpoint
ALTER TABLE "units" ADD COLUMN "merged_into_id" bigint;--> statement-breakpoint
ALTER TABLE "duplicate_candidates" ADD CONSTRAINT "duplicate_candidates_unit_low_id_units_id_fk" FOREIGN KEY ("unit_low_id") REFERENCES "public"."units"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "duplicate_candidates" ADD CONSTRAINT "duplicate_candidates_unit_high_id_units_id_fk" FOREIGN KEY ("unit_high_id") REFERENCES "public"."units"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "duplicate_candidates_pair_idx" ON "duplicate_candidates" USING btree ("unit_low_id","unit_high_id");--> statement-breakpoint
CREATE INDEX "duplicate_candidates_status_idx" ON "duplicate_candidates" USING btree ("status");--> statement-breakpoint
CREATE INDEX "duplicate_candidates_high_idx" ON "duplicate_candidates" USING btree ("unit_high_id");--> statement-breakpoint
ALTER TABLE "units" ADD CONSTRAINT "units_merged_into_id_units_id_fk" FOREIGN KEY ("merged_into_id") REFERENCES "public"."units"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "units" ADD CONSTRAINT "units_merged_into" CHECK ("units"."merged_into_id" is null or ("units"."status" = 'merged' and "units"."merged_into_id" <> "units"."id"));--> statement-breakpoint
ALTER TABLE "units" ADD CONSTRAINT "units_status_check" CHECK ("units"."status" in ('active', 'stale', 'sold', 'withdrawn', 'merged'));