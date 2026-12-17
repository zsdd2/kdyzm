export const genericCarrier = value =>
  /^(?:快递|物流|快递公司|物流公司|其他|其它|其他快递|其它快递|未知|未知快递|未知物流|UNKNOWN|OTHER|EXPRESS)$/iu
    .test(String(value || '').normalize('NFKC').trim());

export const carrierKey = value => {
  if (genericCarrier(value)) return '';
  const name = String(value || '').normalize('NFKC').toUpperCase().replace(/[\s._-]+/gu, '');
  for (const [pattern, key] of [[/中通|^ZTO(?:EXPRESS)?$/, 'ZTO'], [/圆通|^YTO(?:EXPRESS)?$/, 'YTO'],
    [/申通|^STO(?:EXPRESS)?$/, 'STO'], [/顺丰|^SF(?:EXPRESS)?$/, 'SF'], [/韵达|^YUNDA(?:EXPRESS)?$/, 'YUNDA'],
    [/极兔|^JT(?:S?D)?(?:EXPRESS)?$/, 'JTSD'], [/邮政快递包裹|^YZPY$/, 'YZPY'], [/^EMS$/, 'EMS'],
    [/邮政/, 'EMS'], [/京东|^JD(?:EXPRESS)?$/, 'JD'], [/百世|^HTKY(?:EXPRESS)?$/, 'HTKY']]) if (pattern.test(name)) return key;
  return name;
};
