/** An error the tool caller caused or can fix; its message is shown to them as-is. */
export class BookMCPError extends Error {
  override name = "BookMCPError";
}
