CREATE TABLE "settings_history" (
	"restaurantId" text NOT NULL,
	"version" integer NOT NULL,
	"actor" text NOT NULL,
	"patch" jsonb NOT NULL,
	"occurredAt" timestamp with time zone NOT NULL,
	CONSTRAINT "settings_history_restaurantId_version_pk" PRIMARY KEY("restaurantId","version")
);
--> statement-breakpoint
CREATE TABLE "customers" (
	"restaurantId" text NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	CONSTRAINT "customers_restaurantId_id_pk" PRIMARY KEY("restaurantId","id")
);
--> statement-breakpoint
CREATE TABLE "order_events" (
	"restaurantId" text NOT NULL,
	"orderId" uuid NOT NULL,
	"version" integer NOT NULL,
	"action" text NOT NULL,
	"previous" text,
	"status" text NOT NULL,
	"actor" text NOT NULL,
	"occurredAt" timestamp with time zone NOT NULL,
	CONSTRAINT "order_events_restaurantId_orderId_version_pk" PRIMARY KEY("restaurantId","orderId","version")
);
--> statement-breakpoint
CREATE TABLE "menu_items" (
	"restaurantId" text NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"priceCents" integer NOT NULL,
	"available" boolean NOT NULL,
	CONSTRAINT "menu_items_restaurantId_id_pk" PRIMARY KEY("restaurantId","id"),
	CONSTRAINT "price_range" CHECK ("menu_items"."priceCents" between 0 and 100000)
);
--> statement-breakpoint
CREATE TABLE "orders" (
	"restaurantId" text NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"customerId" uuid NOT NULL,
	"mode" text NOT NULL,
	"lines" jsonb NOT NULL,
	"subtotalCents" integer NOT NULL,
	"feeCents" integer NOT NULL,
	"totalCents" integer NOT NULL,
	"timezone" text NOT NULL,
	"fulfillmentAt" timestamp with time zone NOT NULL,
	"createdAt" timestamp with time zone NOT NULL,
	"quoteId" uuid NOT NULL,
	"status" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	CONSTRAINT "orders_restaurantId_id_pk" PRIMARY KEY("restaurantId","id"),
	CONSTRAINT "orders_restaurantId_quoteId_unique" UNIQUE("restaurantId","quoteId"),
	CONSTRAINT "order_math" CHECK ("orders"."totalCents" = "orders"."subtotalCents" + "orders"."feeCents" and "orders"."subtotalCents" >= 0 and "orders"."feeCents" >= 0 and ("orders"."mode" = 'delivery' or "orders"."feeCents" = 0))
);
--> statement-breakpoint
CREATE TABLE "proposals" (
	"restaurantId" text NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"command" jsonb NOT NULL,
	"before" jsonb NOT NULL,
	"expectedVersion" integer NOT NULL,
	"expiresAt" timestamp with time zone NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"resultVersion" integer,
	CONSTRAINT "proposals_restaurantId_id_pk" PRIMARY KEY("restaurantId","id")
);
--> statement-breakpoint
CREATE TABLE "quotes" (
	"restaurantId" text NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"customerId" uuid NOT NULL,
	"mode" text NOT NULL,
	"lines" jsonb NOT NULL,
	"subtotalCents" integer NOT NULL,
	"feeCents" integer NOT NULL,
	"totalCents" integer NOT NULL,
	"timezone" text NOT NULL,
	"fulfillmentAt" timestamp with time zone NOT NULL,
	"createdAt" timestamp with time zone NOT NULL,
	CONSTRAINT "quotes_restaurantId_id_pk" PRIMARY KEY("restaurantId","id")
);
--> statement-breakpoint
CREATE TABLE "restaurants" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"tokenHash" text NOT NULL,
	CONSTRAINT "restaurants_tokenHash_unique" UNIQUE("tokenHash")
);
--> statement-breakpoint
CREATE TABLE "settings" (
	"restaurantId" text PRIMARY KEY NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"acceptingOrders" boolean NOT NULL,
	"pickupEnabled" boolean NOT NULL,
	"deliveryEnabled" boolean NOT NULL,
	"timezone" text NOT NULL,
	"hours" jsonb NOT NULL,
	"prepMinutes" integer NOT NULL,
	"pickupMinimumCents" integer NOT NULL,
	"deliveryMinimumCents" integer NOT NULL,
	"deliveryFeeCents" integer NOT NULL,
	"autoAccept" boolean NOT NULL,
	CONSTRAINT "valid_amounts" CHECK ("settings"."prepMinutes" between 0 and 1440 and "settings"."pickupMinimumCents" >= 0 and "settings"."deliveryMinimumCents" >= 0 and "settings"."deliveryFeeCents" >= 0)
);
--> statement-breakpoint
CREATE TABLE "submissions" (
	"restaurantId" text NOT NULL,
	"key" text NOT NULL,
	"fingerprint" text NOT NULL,
	"result" jsonb,
	CONSTRAINT "submissions_restaurantId_key_pk" PRIMARY KEY("restaurantId","key")
);
--> statement-breakpoint
ALTER TABLE "settings_history" ADD CONSTRAINT "settings_history_restaurantId_restaurants_id_fk" FOREIGN KEY ("restaurantId") REFERENCES "public"."restaurants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customers" ADD CONSTRAINT "customers_restaurantId_restaurants_id_fk" FOREIGN KEY ("restaurantId") REFERENCES "public"."restaurants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_events" ADD CONSTRAINT "order_events_restaurantId_restaurants_id_fk" FOREIGN KEY ("restaurantId") REFERENCES "public"."restaurants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_events" ADD CONSTRAINT "order_events_restaurantId_orderId_orders_restaurantId_id_fk" FOREIGN KEY ("restaurantId","orderId") REFERENCES "public"."orders"("restaurantId","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "menu_items" ADD CONSTRAINT "menu_items_restaurantId_restaurants_id_fk" FOREIGN KEY ("restaurantId") REFERENCES "public"."restaurants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_restaurantId_restaurants_id_fk" FOREIGN KEY ("restaurantId") REFERENCES "public"."restaurants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_restaurantId_quoteId_quotes_restaurantId_id_fk" FOREIGN KEY ("restaurantId","quoteId") REFERENCES "public"."quotes"("restaurantId","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_restaurantId_customerId_customers_restaurantId_id_fk" FOREIGN KEY ("restaurantId","customerId") REFERENCES "public"."customers"("restaurantId","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "proposals" ADD CONSTRAINT "proposals_restaurantId_restaurants_id_fk" FOREIGN KEY ("restaurantId") REFERENCES "public"."restaurants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quotes" ADD CONSTRAINT "quotes_restaurantId_restaurants_id_fk" FOREIGN KEY ("restaurantId") REFERENCES "public"."restaurants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quotes" ADD CONSTRAINT "quotes_restaurantId_customerId_customers_restaurantId_id_fk" FOREIGN KEY ("restaurantId","customerId") REFERENCES "public"."customers"("restaurantId","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settings" ADD CONSTRAINT "settings_restaurantId_restaurants_id_fk" FOREIGN KEY ("restaurantId") REFERENCES "public"."restaurants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "submissions" ADD CONSTRAINT "submissions_restaurantId_restaurants_id_fk" FOREIGN KEY ("restaurantId") REFERENCES "public"."restaurants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "restaurant_history" ON "orders" USING btree ("restaurantId","createdAt","id");