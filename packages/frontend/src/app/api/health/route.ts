import { NextResponse } from 'next/server';
import { APP_VERSION } from '@/lib/app-meta';

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' };

export async function GET() {
  try {
    return NextResponse.json(
      {
        status: 'ok',
        timestamp: new Date().toISOString(),
        service: 'aichat-frontend',
        version: process.env.APP_VERSION?.trim() || APP_VERSION,
        environment: process.env.NODE_ENV || 'unknown',
        uptime: process.uptime(),
      },
      { headers: NO_STORE_HEADERS },
    );
  } catch (error) {
    return NextResponse.json(
      {
        status: 'error',
        message: 'Health check failed',
        timestamp: new Date().toISOString(),
      },
      { status: 500, headers: NO_STORE_HEADERS },
    );
  }
}

export async function HEAD() {
  return new Response(null, { status: 200, headers: NO_STORE_HEADERS });
}
