import type { APIRoute } from 'astro';
import { verifyAdminSession } from '@/lib/auth';
import { queryTrafficRecords } from '@/lib/traffic';

export const prerender = false;

export const GET: APIRoute = async ({ request }) => {
  const session = verifyAdminSession(request);
  if (!session.authenticated) {
    return new Response(
      JSON.stringify({ success: false, error: 'Unauthorized. Please log in to view traffic telemetry.' }),
      { status: 401, headers: { 'Content-Type': 'application/json' } }
    );
  }

  try {
    const url = new URL(request.url);
    const hoursParam = parseInt(url.searchParams.get('hours') || '72', 10);
    const offsetParam = parseInt(url.searchParams.get('offset') || '0', 10);
    const limitParam = parseInt(url.searchParams.get('limit') || '20', 10);
    const searchParam = url.searchParams.get('search') || '';

    const result = await queryTrafficRecords({
      hours: isNaN(hoursParam) ? 72 : hoursParam,
      offset: isNaN(offsetParam) ? 0 : offsetParam,
      limit: isNaN(limitParam) ? 20 : limitParam,
      search: searchParam,
    });

    return new Response(
      JSON.stringify({
        success: true,
        data: result.records,
        pagination: {
          total: result.total,
          offset: result.offset,
          limit: result.limit,
          hasMore: result.hasMore,
          hours: result.hours,
        },
        source: result.source,
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  } catch (err: any) {
    return new Response(
      JSON.stringify({
        success: false,
        error: err.message || 'Failed to retrieve site traffic telemetry.',
      }),
      { status: 500, headers: { 'Content-Type': 'application/json' } }
    );
  }
};
