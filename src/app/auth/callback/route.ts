import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';

export async function GET(request: NextRequest) {
  const { searchParams, origin } = new URL(request.url);
  const code = searchParams.get('code');

  if (!code) {
    return NextResponse.redirect(`${origin}/login?error=no_code`);
  }

  const supabase = await createClient();
  const { data, error } = await supabase.auth.exchangeCodeForSession(code);

  if (error || !data.session) {
    return NextResponse.redirect(`${origin}/login?error=auth_failed`);
  }

  // Pass provider tokens as hash fragments so they never appear in server logs.
  // Always return to our own home page: a destination taken from the URL would
  // let a crafted sign-in link send these tokens to another site.
  const providerToken = data.session.provider_token ?? '';
  const providerRefreshToken = data.session.provider_refresh_token ?? '';

  const hash = new URLSearchParams();
  if (providerToken) hash.set('pt', providerToken);
  if (providerRefreshToken) hash.set('prt', providerRefreshToken);

  return NextResponse.redirect(`${origin}/#${hash.toString()}`);
}
