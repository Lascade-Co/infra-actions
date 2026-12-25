// The Worker's bindings. Every credential is optional: without it the panels it feeds say so and the rest of the
// site works. ACCESS_AUD is the exception: without it no API call is answered.
export interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
  /** The "Application Audience (AUD) Tag" of the Access app in front of this site. */
  ACCESS_AUD?: string;
  ONEUPTIME_API_KEY?: string;
  /** OneUptime sits behind the staff login: an Access service token lets this Worker through. */
  ONEUP_ACCESS_CLIENT_ID?: string;
  ONEUP_ACCESS_CLIENT_SECRET?: string;
  DIGITALOCEAN_TOKEN?: string;
  CLOUDFLARE_ANALYTICS_TOKEN?: string;
  GITHUB_APP_CLIENT_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
}

/** The parts of the outside world the code uses, so that tests can stand in for them. */
export interface Outside {
  fetch: typeof fetch;
  now(): number;
}
