/** "s-2vcpu-4gb-amd" -> "2 vCPU, 4 GB". Any other slug as it is. */
export function sizeText(slug: string | null | undefined): string {
  const m = /(\d+)vcpu-(\d+)(gb|mb)/.exec(slug ?? "");
  return m ? `${m[1]} vCPU, ${m[2]} ${m[3]!.toUpperCase()}` : (slug ?? "");
}
