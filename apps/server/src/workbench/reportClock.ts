/**
 * 报告时间：按项目时区格式化并显示偏移，缺省 Asia/Shanghai。
 * ACT: 同一时刻在不同宿主时区得到同一月日与偏移，不读宿主本地字段。
 */
export const defaultReportTimeZone = "Asia/Shanghai";

const pad = (value: number) => String(value).padStart(2, "0");

function zoneOffsetLabel(timeZone: string, at: Date) {
  // 用该时区的本地时间与 UTC 差值算偏移，交给 Intl 输出 ±HH:MM。
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour12: false,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(at);
  const value = (type: string) => parts.find(part => part.type === type)?.value ?? "00";
  const asUtc = Date.UTC(Number(value("year")), Number(value("month")) - 1, Number(value("day")), Number(value("hour")), Number(value("minute")), Number(value("second")));
  const offsetMinutes = Math.round((asUtc - at.getTime()) / 60000);
  const sign = offsetMinutes < 0 ? "-" : "+";
  const absolute = Math.abs(offsetMinutes);
  return { offsetLabel: `${sign}${pad(Math.floor(absolute / 60))}:${pad(absolute % 60)}`, local: { month: value("month"), day: value("day"), hour: value("hour"), minute: value("minute") } };
}

/** 报告用时间标签：MM-DD HH:mm+08:00（显式时区偏移）。 */
export function formatReportTime(iso: string, timeZone = defaultReportTimeZone) {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) throw new Error("报告时间无效");
  const { offsetLabel, local } = zoneOffsetLabel(timeZone, at);
  return `${local.month}-${local.day} ${local.hour}:${local.minute}${offsetLabel}`;
}

export function formatReportStamp(iso: string, timeZone = defaultReportTimeZone) {
  return formatReportTime(iso, timeZone);
}
