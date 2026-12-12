import { CalendarError, serveCalendar, refreshCalendar, type Calendar } from './calendar';
import { calendarNames, syncCatalog, type Env } from './catalog';

const allowedOrigins = new Set([
  'https://um-calendar-frontend.pages.dev',
  'https://umcalendar.com',
]);
// Branch and commit previews of the frontend; only its own Pages project can create these names.
const previewOrigin = /^https:\/\/[a-z0-9-]+\.um-calendar-frontend\.pages\.dev$/;

export default {
  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    try {
      if (controller.cron === '17 * * * *') {
        const count = await syncCatalog(env.DB);
        console.log(JSON.stringify({ event: 'catalog_sync', count }));
        return;
      }
      if (controller.cron !== '* * * * *') throw new Error('Unknown schedule');
      // ponytail: capacity is 60 calendars/hour; revisit batching when the catalog exceeds 60.
      const due = await env.DB.prepare('SELECT * FROM calendars WHERE attempted_at <= ? ORDER BY attempted_at, code LIMIT 1')
        .bind(Date.now() - 3_600_000).all<Calendar>();
      let failed = 0;
      for (const calendar of due.results) {
        try {
          await refreshCalendar(env.DB, calendar);
          console.log(JSON.stringify({ event: 'calendar_sync', code: calendar.code, success: true }));
        } catch (error) {
          failed++;
          console.error(JSON.stringify({ event: 'calendar_sync', code: calendar.code, success: false,
            status: error instanceof CalendarError ? error.status : 503 }));
        }
      }
      console.log(JSON.stringify({ event: 'refresh_batch', attempted: due.results.length, failed }));
      if (failed) throw new Error('Calendar refresh batch had failures');
    } catch {
      console.error(JSON.stringify({ event: 'scheduled_failed', cron: controller.cron }));
      throw new Error('Scheduled refresh failed');
    }
  },
  async fetch(request: Request, env: Env): Promise<Response> {
    const origin = request.headers.get('Origin');
    const headers = new Headers({ Vary: 'Origin' });
    if (origin) {
      if (!allowedOrigins.has(origin) && !previewOrigin.test(origin)) return new Response(null, { status: 403, headers });
      headers.set('Access-Control-Allow-Origin', origin);
      headers.set('Access-Control-Allow-Methods', 'GET, OPTIONS');
      headers.set('Access-Control-Allow-Headers', 'Content-Type');
    }
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
    if (request.method !== 'GET') {
      headers.set('Allow', 'GET, OPTIONS');
      return new Response(null, { status: 405, headers });
    }
    if (new URL(request.url).pathname === '/health') {
      headers.set('Content-Type', 'application/json');
      return new Response(JSON.stringify({ message: 'pong' }), { headers });
    }
    const path = new URL(request.url).pathname;
    if (path.startsWith('/data/')) {
      try {
        const { success } = await env.RATE_LIMITER.limit({ key: request.headers.get('CF-Connecting-IP') ?? 'local' });
        if (!success) return new Response(JSON.stringify({ error: 'too many requests' }), { status: 429, headers });
      } catch {
        console.error(JSON.stringify({ event: 'rate_limit_failed' }));
        return new Response(null, { status: 503, headers });
      }
    }
    if (path.startsWith('/data/cal/')) {
      let name: string;
      try { name = decodeURIComponent(path.slice('/data/cal/'.length)).trim(); }
      catch { return new Response(null, { status: 400, headers }); }
      try { return await serveCalendar(env.DB, name, headers); }
      catch (error) {
        const status = error instanceof CalendarError ? error.status : 503;
        console.error(JSON.stringify({ event: 'calendar_failed', status }));
        return new Response(null, { status, headers });
      }
    }
    if (path === '/data/names') {
      try {
        headers.set('Content-Type', 'application/json');
        return new Response(JSON.stringify(await calendarNames(env.DB)), { headers });
      } catch {
        console.error(JSON.stringify({ event: 'names_failed' }));
        return new Response(null, { status: 503, headers });
      }
    }
    return new Response(null, { status: 404, headers });
  },
} satisfies ExportedHandler<Env>;
