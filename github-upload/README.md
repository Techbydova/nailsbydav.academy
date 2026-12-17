# NailsByDav Studio

Standalone salon and academy website with a Node.js backend.

## Run locally

Install Node.js 20 or newer, then from this folder run:

```bash
npm start
```

Open http://localhost:3000.

## Student payments

New student enrollments use Paddle overlay checkout. Student access remains
locked until the server receives and verifies Paddle's signed
`transaction.completed` webhook. Paddle subscription events keep renewal and
cancellation state in sync.

Configure these environment variables before accepting payments:

```text
PADDLE_ENVIRONMENT=sandbox
PADDLE_CLIENT_TOKEN=test_your-client-token
PADDLE_WEBHOOK_SECRET=pdl_ntfset_your-notification-destination-secret
DATABASE_URL=postgresql://postgres.<project-ref>:<password>@<pooler-host>:6543/postgres
```

The server uses PostgreSQL for student accounts, bookings, and contact requests
when `DATABASE_URL` is set. On first startup it creates its state table and
imports matching JSON records only when a database record is absent. Set the
Supabase connection string as the `DATABASE_URL` secret in Render; never commit
it. Production startup fails if this setting is missing, so requests cannot
silently write account data to Render's temporary filesystem.
The bundled Supabase root CA is used to verify TLS certificates for database
connections.

The six Sandbox price IDs created for Beginner, Intermediate, and Master
monthly and annual subscriptions are configured in `subscription-utils.js`.
For a production account, set `PADDLE_ENVIRONMENT=production` and provide all
six live price IDs using `PADDLE_PRICE_<COURSE>_<CYCLE>` variables, for example
`PADDLE_PRICE_BEGINNER_MONTHLY` and `PADDLE_PRICE_ADVANCED_ANNUAL`.

Create a notification destination at `/api/paddle/webhook` in Paddle and
subscribe it to `transaction.completed`, `subscription.created`,
`subscription.updated`, and `subscription.canceled`. Store the destination's
endpoint secret as `PADDLE_WEBHOOK_SECRET`; the server verifies the
`Paddle-Signature` header before changing student access. Never commit tokens or
webhook secrets. Use Sandbox credentials and test prices before switching to
production.

The legacy `/api/paystack/webhook` endpoint remains available to process
existing Paystack subscriptions during migration. New checkout sessions use
Paddle; existing Paystack subscriptions are not automatically canceled.

## Backend routes

- `GET /api/courses` - academy course catalog
- `GET /api/courses/:courseId` - public course details by ID or slug; lesson content and private materials are not returned
- `GET /api/services` - salon service catalog
- `POST /api/bookings` - saves appointment requests to PostgreSQL (or local JSON during local development)
- `POST /api/student/courses/:courseId/complete` - records the next course lesson for a logged-in, paid student

Academy course records live in `data/courses.json`. Existing student enrollments
keep their course IDs (`beginner`, `masterclass`, `advanced`, and `professional`);
student accounts and numeric course progress are stored in PostgreSQL when
`DATABASE_URL` is configured. The public catalog and course detail page use the
shared course records, while full lesson records and materials are included only
in authenticated paid-student responses.

Booking payload fields: `name`, `email`, `service`, and `date`. The optional `message` field is also preserved.
