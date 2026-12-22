# Aurora Event Management Service

Manages sessions (events) for Aurora: online or offline sessions, one-time or repeating (daily or weekly), linked to one or more cohorts. For online Zoom sessions it can mark attendance from the Zoom participant list and send it to the attendance service.

- **Framework**: NestJS (TypeScript)
- **Database**: PostgreSQL with TypeORM
- **Optional**: Kafka (publishes event created/updated/deleted messages), Zoom (online-meeting attendance)
- **API docs**: Swagger at `http://localhost:3000/api/swagger-docs`

## Data model

| Table | What it holds |
|---|---|
| `Events` | A session series: whether it repeats, the repeat rule, the end date |
| `EventDetails` | Title, description, online/offline, location, status (`live`, `draft`, `inActive`, `archived`), meeting details, and `metadata` (the linked cohorts are in `metadata.cohortIds`) |
| `EventRepetition` | One row per session date. Its `eventRepetitionId` is the session ID that the frontend and the attendance service use |
| `EventAttendees` | Enrolment and online join/leave history (mostly unused) |
| `RolePermission` | Role-permission module (not enforced) |

## API overview

All routes are under the `/event-service` prefix and need an `Authorization: Bearer <token>` header (the user ID is read from the token).

| Method and path | Purpose |
|---|---|
| `POST /event-service/event/v1/create` | Create a one-time or repeating session |
| `POST /event-service/event/v1/list` | Search sessions (date range, title, status, online/offline, cohorts, creator) |
| `PATCH /event-service/event/v1/:eventRepetitionId` | Edit one session, or the whole series with `isMainEvent: true` |
| `POST /event-service/attendance/v1/markeventattendance` | Mark attendance for an online session from the Zoom participant list |
| `/event-service/attendees/v1/...` | Attendee records (mostly unused) |

## Setup

### Prerequisites
- Node.js 22 (the version the Dockerfile uses) and npm
- PostgreSQL 12 or higher, with an empty database for this service
- Optional: Kafka, a Zoom server-to-server OAuth app, and running user and attendance services (all three are only needed for online-meeting attendance)

### Steps
```bash
# Clone your fork of tekdi/aurora-event-management-service
git clone https://github.com/<your-account>/aurora-event-management-service.git
cd aurora-event-management-service

# Install dependencies
npm install

# Create a .env file (see Environment variables below)

# Create the database tables (once per new database)
npm run migration:run

# Start the service (port 3000)
npm run start:dev
```

When the service is up, the log shows `Nest application successfully started`. If Zoom or the attendance settings are missing, it also prints a warning naming them; sessions still work.

### Database setup
The service does not create its tables on startup (`synchronize` is off). Create them with the TypeORM migrations:

```bash
npm run migration:run      # create the tables / apply pending migrations
npm run migration:revert   # undo the last migration
npm run migration:create   # start a new, empty migration file in src/migrations
```

The first migration (`CreateEventTables`) only creates what is missing, so running it against a database that already has these tables changes nothing; it just records the migration as done.

## Environment variables

```bash
# Database (required)
POSTGRES_HOST=localhost
POSTGRES_PORT=5432
POSTGRES_DATABASE=aurora_event
POSTGRES_USERNAME=postgres
POSTGRES_PASSWORD=your_password

# Sessions (required)
TIMEZONE=Asia/Kolkata            # time zone used to build repeating sessions
EVENT_CREATION_LIMIT=200         # maximum session dates created for one repeating series

# Kafka (optional)
KAFKA_ENABLED=false
KAFKA_BROKERS=localhost:9092
KAFKA_TOPIC=event-topic

# Online-meeting attendance (optional: only needed to mark attendance from Zoom)
ONLINE_MEETING_ADAPTER=zoom
USER_SERVICE=http://localhost:3000       # user service base URL
ATTENDANCE_SERVICE=http://localhost:3003 # attendance service base URL
ZOOM_ACCOUNT_ID=
ZOOM_USERNAME=                    # Zoom app client ID
ZOOM_PASSWORD=                    # Zoom app client secret
ZOOM_AUTH_URL=https://zoom.us/oauth/token
ZOOM_PAST_MEETINGS=https://api.zoom.us/v2/past_meetings
```

The service always listens on port 3000 (set in `src/main.ts`). If the user service also runs on 3000 on the same machine, run one of them in a container or on another host.

Never commit `.env`.

## Tests
```bash
npm run test
```
