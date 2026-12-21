import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Creates the event-management tables, matching the schema that runs on the existing
 * deployment (public schema only).
 *
 * Everything is created only if it does not exist yet, so running this against a database
 * that already has these tables changes nothing.
 */
export class CreateEventTables1797465600000 implements MigrationInterface {
  name = 'CreateEventTables1797465600000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE EXTENSION IF NOT EXISTS pgcrypto`);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS public."EventDetails" (
        "eventDetailId" uuid DEFAULT gen_random_uuid() NOT NULL,
        title character varying NOT NULL,
        "shortDescription" character varying NOT NULL,
        "eventType" character varying NOT NULL,
        "isRestricted" boolean DEFAULT false NOT NULL,
        location character varying,
        longitude double precision,
        latitude double precision,
        "onlineProvider" character varying,
        "maxAttendees" integer DEFAULT 0,
        recordings jsonb,
        status character varying NOT NULL,
        description text NOT NULL,
        "createdAt" timestamp with time zone DEFAULT now() NOT NULL,
        "updatedAt" timestamp with time zone DEFAULT now() NOT NULL,
        "meetingDetails" jsonb,
        "createdBy" uuid,
        "updatedBy" uuid,
        "idealTime" integer,
        metadata jsonb,
        attendees text[],
        CONSTRAINT "EventDetails_pkey" PRIMARY KEY ("eventDetailId")
      )
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS public."Events" (
        "eventId" uuid DEFAULT gen_random_uuid() NOT NULL,
        "isRecurring" boolean DEFAULT false NOT NULL,
        "recurrenceEndDate" timestamp with time zone,
        "recurrencePattern" jsonb NOT NULL,
        "createdAt" timestamp with time zone DEFAULT now() NOT NULL,
        "updatedAt" timestamp with time zone DEFAULT now() NOT NULL,
        "autoEnroll" boolean DEFAULT false,
        "registrationStartDate" timestamp with time zone,
        "registrationEndDate" timestamp with time zone,
        "createdBy" uuid,
        "updatedBy" uuid,
        "eventDetailId" uuid,
        CONSTRAINT "Event_pkey" PRIMARY KEY ("eventId"),
        CONSTRAINT "Events_eventDetailId_fkey" FOREIGN KEY ("eventDetailId")
          REFERENCES public."EventDetails"("eventDetailId") MATCH FULL ON UPDATE CASCADE ON DELETE CASCADE
      )
    `);
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS fki_event_details_id ON public."Events" USING btree ("eventDetailId")`,
    );

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS public."EventRepetition" (
        "eventRepetitionId" uuid DEFAULT gen_random_uuid() NOT NULL,
        "eventId" uuid,
        "eventDetailId" uuid,
        "onlineDetails" jsonb,
        "startDateTime" timestamp with time zone DEFAULT timezone('utc'::text, now()),
        "endDateTime" timestamp with time zone DEFAULT timezone('utc'::text, now()),
        "createdAt" timestamp with time zone DEFAULT now(),
        "updatedAt" timestamp with time zone DEFAULT now(),
        "createdBy" uuid,
        "updatedBy" uuid,
        "erMetaData" jsonb DEFAULT '{}'::jsonb,
        CONSTRAINT "EventRepetition_pkey" PRIMARY KEY ("eventRepetitionId"),
        CONSTRAINT "EventRepetition_eventDetailId_fkey" FOREIGN KEY ("eventDetailId")
          REFERENCES public."EventDetails"("eventDetailId"),
        CONSTRAINT "EventRepetition_eventId_fkey" FOREIGN KEY ("eventId")
          REFERENCES public."Events"("eventId")
      )
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS public."EventAttendees" (
        "eventAttendeesId" uuid DEFAULT gen_random_uuid() NOT NULL,
        "userId" uuid,
        "eventRepetitionId" uuid,
        "isAttended" boolean,
        "joinedLeftHistory" jsonb,
        duration integer,
        status character varying,
        "enrolledAt" timestamp with time zone,
        "enrolledBy" uuid,
        "updatedAt" timestamp with time zone,
        "updatedBy" uuid,
        "eventId" uuid,
        CONSTRAINT "EventAttendees_pkey" PRIMARY KEY ("eventAttendeesId"),
        CONSTRAINT "EventAttendees_eventId_fkey" FOREIGN KEY ("eventId")
          REFERENCES public."Events"("eventId"),
        CONSTRAINT "EventAttendees_eventRepetitionId_fkey" FOREIGN KEY ("eventRepetitionId")
          REFERENCES public."EventRepetition"("eventRepetitionId")
      )
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS public."RolePermission" (
        "rolePermissionId" uuid NOT NULL,
        module character varying NOT NULL,
        "apiPath" character varying NOT NULL,
        "roleTitle" character varying NOT NULL,
        "requestType" text[] NOT NULL,
        "createdAt" timestamp with time zone,
        "updatedAt" timestamp with time zone,
        "createdBy" uuid,
        "updatedBy" uuid
      )
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS public."RolePermission"`);
    await queryRunner.query(`DROP TABLE IF EXISTS public."EventAttendees"`);
    await queryRunner.query(`DROP TABLE IF EXISTS public."EventRepetition"`);
    await queryRunner.query(`DROP TABLE IF EXISTS public."Events"`);
    await queryRunner.query(`DROP TABLE IF EXISTS public."EventDetails"`);
  }
}
