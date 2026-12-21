CREATE TABLE "assistant_turns" (
	"restaurantId" text NOT NULL,
	"conversationId" uuid NOT NULL,
	"turn" integer NOT NULL,
	"input" text NOT NULL,
	"steps" jsonb NOT NULL,
	"message" text NOT NULL,
	"outcome" text NOT NULL,
	"proposalId" uuid,
	"createdAt" timestamp with time zone NOT NULL,
	CONSTRAINT "assistant_turns_restaurantId_conversationId_turn_pk" PRIMARY KEY("restaurantId","conversationId","turn")
);
--> statement-breakpoint
ALTER TABLE "assistant_turns" ADD CONSTRAINT "assistant_turns_restaurantId_restaurants_id_fk" FOREIGN KEY ("restaurantId") REFERENCES "public"."restaurants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assistant_turns" ADD CONSTRAINT "assistant_turns_restaurantId_proposalId_proposals_restaurantId_id_fk" FOREIGN KEY ("restaurantId","proposalId") REFERENCES "public"."proposals"("restaurantId","id") ON DELETE no action ON UPDATE no action;