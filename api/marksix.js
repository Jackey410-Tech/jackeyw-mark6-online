// Vercel Serverless Function: 香港六合彩實時開獎、派彩與下期彩池抓取接口
// 設計為三層容錯架構：HKJC 官方 GraphQL（主） -> 公開香港六合彩網頁解析（後備） -> 安全保底

const HKJC_GRAPHQL_URL = 'https://info.cld.hkjc.com/graphql/base/';

const GRAPHQL_QUERIES = [
  {
    name: 'hkjc_full',
    operationName: 'marksixResult',
    query: `fragment lotteryDrawsFragment on LotteryDraw {
      id
      year
      no
      openDate
      closeDate
      drawDate
      status
      snowballCode
      snowballName_en
      snowballName_ch
      lotteryPool {
        sell
        status
        totalInvestment
        jackpot
        unitBet
        estimatedPrize
        derivedFirstPrizeDiv
        lotteryPrizes {
          type
          winningUnit
          dividend
        }
      }
      drawResult {
        drawnNo
        xDrawnNo
      }
    }
    query marksixResult($lastNDraw: Int, $startDate: String, $endDate: String, $drawType: LotteryDrawType) {
      lotteryDraws(lastNDraw: $lastNDraw, startDate: $startDate, endDate: $endDate, drawType: $drawType) {
        ...lotteryDrawsFragment
      }
    }`
  },
  {
    name: 'hkjc_alt_string_type',
    operationName: 'marksixResult',
    query: `fragment lotteryDrawsFragment on LotteryDraw {
      id
      year
      no
      openDate
      closeDate
      drawDate
      status
      snowballCode
      snowballName_en
      snowballName_ch
      lotteryPool {
        sell
        status
        totalInvestment
        jackpot
        unitBet
        estimatedPrize
        derivedFirstPrizeDiv
        lotteryPrizes {
          type
          winningUnit
          dividend
        }
      }
      drawResult {
        drawnNo
        xDrawnNo
      }
    }
    query marksixResult($lastNDraw: Int, $startDate: String, $endDate: String, $drawType: String) {
      lotteryDraws(lastNDraw: $lastNDraw, startDate: $startDate, endDate: $endDate, drawType: $drawType) {
        ...lotteryDrawsFragment
      }
    }`
  },
  {
    name: 'hkjc_next_and_recent',
    operationName: 'marksixDraw',
    query: `query marksixDraw {
      lotteryDraws {
        id
        year
        no
        openDate
        closeDate
        drawDate
        status
        snowballCode
        snowballName_ch
        lotteryPool {
          sell
          status
          totalInvestment
          jackpot
          estimatedPrize
          derivedFirstPrizeDiv
          lotteryPrizes {
            type
            winningUnit
            dividend
          }
        }
        drawResult {
          drawnNo
          xDrawnNo
        }
      }
    }`
  }
];

function cleanDateStr(raw) {
  if (!raw) return '';
  const m = String(raw).match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  const m2 = String(raw).match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (m2) return `${m2[3]}-${m2[2].padStart(2, '0')}-${m2[1].padStart(2, '0')}`;
  return String(raw).slice(0, 10);
}

function parseMoney(val) {
  if (val === null || val === undefined || val === '') return 0;
  const num = Number(String(val).replace(/[^\d.]/g, ''));
  return Number.isFinite(num) ? num : 0;
}

function formatPeriod(d) {
  if (d.id && String(d.id).includes('/')) return `${d.id}期`;
  const y = String(d.year || '').slice(-2);
  const no = String(d.no || '').padStart(3, '0');
  if (y && no && no !== '000') return `${y}/${no}期`;
  return d.id ? `${d.id}期` : '最新期';
}

function normalizePrizes(rawPrizes) {
  const result = {
    first: { units: null, dividend: 0, text: '待公佈' },
    second: { units: null, dividend: 0, text: '待公佈' },
    third: { units: null, dividend: 0, text: '待公佈' }
  };
  if (!Array.isArray(rawPrizes)) return result;

  rawPrizes.forEach(p => {
    const t = String(p.type || p.division || '').toLowerCase();
        const rawUnits = p.winningUnit !== undefined ? Number(p.winningUnit) : (p.winningUnits !== undefined ? Number(p.winningUnits) : null);
    const units = (rawUnits !== null && Number.isFinite(rawUnits)) ? Number((rawUnits / 10).toFixed(1)) : null;
    const dividend = parseMoney(p.dividend ?? p.payoutAmount ?? p.unitPrize);

    const fmtEntry = () => {
      if (units === 0 || (units === null && dividend === 0)) {
        return { units: 0, dividend: 0, text: '無人中（獎金撥入下期）' };
      }
      const unitStr = Number.isFinite(units) ? `${units} 注中` : '有人中';
      const divStr = dividend > 0 ? `HK$${dividend.toLocaleString('en-US')}` : '浮動派彩';
      return { units, dividend, text: `${unitStr}｜每注 ${divStr}` };
    };

    if (t === '1' || t.includes('1st') || t.includes('first') || t.includes('頭')) result.first = fmtEntry();
    else if (t === '2' || t.includes('2nd') || t.includes('second') || t.includes('二')) result.second = fmtEntry();
    else if (t === '3' || t.includes('3rd') || t.includes('third') || t.includes('三')) result.third = fmtEntry();
  });
  return result;
}

function parseGraphQLDraws(draws) {
  if (!Array.isArray(draws) || draws.length === 0) return null;

  let nextDraw = null;
  const completed = [];

  for (const d of draws) {
    const res = d.drawResult || {};
    const nums = Array.isArray(res.drawnNo) ? res.drawnNo.map(Number).filter(n => n >= 1 && n <= 49) : [];
    const special = Number(res.xDrawnNo);
    const hasResult = nums.length === 6 && special >= 1 && special <= 49;

    const pool = d.lotteryPool || {};
    const totalInvestment = parseMoney(pool.totalInvestment || d.totalInvestment);
    const estimatedPrize = parseMoney(pool.estimatedPrize || pool.jackpot || d.estimatePrize);
    const snowballName = d.snowballName_ch || d.snowballName || '';

    if (!hasResult) {
      if (!nextDraw) {
        nextDraw = {
          period: formatPeriod(d),
          date: cleanDateStr(d.drawDate),
          closeDateTime: d.closeDate || '',
          snowballName,
          estimatedPrize,
          jackpot: parseMoney(pool.jackpot)
        };
      }
    } else {
      completed.push({
        period: formatPeriod(d),
        date: cleanDateStr(d.drawDate),
        nums: nums.sort((a, b) => a - b),
        special,
        totalInvestment,
        snowballName,
        prizes: normalizePrizes(pool.lotteryPrizes || d.lotteryPrizes)
      });
    }
  }

  completed.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
  if (completed.length === 0 && !nextDraw) return null;

  return {
    latest: completed[0] || null,
    next: nextDraw,
    history: completed.slice(0, 15).map(c => ({
      period: c.period,
      date: c.date,
      nums: c.nums,
      special: c.special
    }))
  };
}

async function fetchFromHKJCGraphQL() {
  const headers = {
    'Content-Type': 'application/json',
    'Accept': 'application/json',
    'Origin': 'https://bet.hkjc.com',
    'Referer': 'https://bet.hkjc.com/ch/marksix',
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
  };

  let nextInfo = null;
  let recentInfo = null;

  try {
    const qNext = GRAPHQL_QUERIES[2];
    const rNext = await fetch(HKJC_GRAPHQL_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify({ operationName: qNext.operationName, variables: {}, query: qNext.query }),
      signal: AbortSignal.timeout(7000)
    });
    if (rNext.ok) {
      const json = await rNext.json();
      const parsed = parseGraphQLDraws(json?.data?.lotteryDraws);
      if (parsed) {
        if (parsed.next) nextInfo = parsed.next;
        if (parsed.latest && !recentInfo) recentInfo = parsed;
      }
    }
  } catch (e) {}

  for (let i = 0; i < 2; i++) {
    try {
      const q = GRAPHQL_QUERIES[i];
      const r = await fetch(HKJC_GRAPHQL_URL, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          operationName: q.operationName,
          variables: { lastNDraw: 15, startDate: null, endDate: null, drawType: 'All' },
          query: q.query
        }),
        signal: AbortSignal.timeout(7000)
      });
      if (!r.ok) continue;
      const json = await r.json();
      const parsed = parseGraphQLDraws(json?.data?.lotteryDraws);
      if (parsed && parsed.latest) {
        recentInfo = parsed;
        if (!nextInfo && parsed.next) nextInfo = parsed.next;
        break;
      }
    } catch (e) {}
  }

  if (!recentInfo && !nextInfo) return null;

  return {
    live: true,
    source: '香港賽馬會官方 GraphQL',
    fetchedAt: new Date().toISOString(),
    latest: recentInfo?.latest || null,
    next: nextInfo || recentInfo?.next || null,
    history: recentInfo?.history || []
  };
}

async function fetchFromFallbackWeb() {
  try {
    const resp = await fetch('https://lottery.hk/en/mark-six/results', {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
      signal: AbortSignal.timeout(6500)
    });
    if (!resp.ok) return null;
    const html = await resp.text();
    const periodM = html.match(/(\d{2}\/\d{3})/);
    const dateM = html.match(/(\d{4}-\d{2}-\d{2})/);
    const ballMatches = [...html.matchAll(/ball[^>]*>\s*0?(\d{1,2})\s*</gi)].map(m => Number(m[1])).filter(n => n >= 1 && n <= 49);
    if (ballMatches.length < 7) return null;
    const nums = ballMatches.slice(0, 6).sort((a, b) => a - b);
    const special = ballMatches[6];
    return {
      live: true,
      source: '公開開獎資訊後備源',
      fetchedAt: new Date().toISOString(),
      latest: {
        period: periodM ? `${periodM[1]}期` : '最新期',
        date: dateM ? dateM[1] : new Date().toISOString().slice(0, 10),
        nums,
        special,
        totalInvestment: 0,
        snowballName: '',
        prizes: {
          first: { units: null, dividend: 0, text: '請點馬會官網查閱詳情' },
          second: { units: null, dividend: 0, text: '請點馬會官網查閱詳情' },
          third: { units: null, dividend: 0, text: '請點馬會官網查閱詳情' }
        }
      },
      next: null,
      history: [{ period: periodM ? `${periodM[1]}期` : '最新期', date: dateM ? dateM[1] : '', nums, special }]
    };
  } catch (e) {
    return null;
  }
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Cache-Control', 's-maxage=300, stale-while-revalidate=600');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  try {
    let data = await fetchFromHKJCGraphQL();
    if (!data) {
      data = await fetchFromFallbackWeb();
    }
    if (data) {
      return res.status(200).json(data);
    }
    return res.status(200).json({
      live: false,
      source: 'fallback',
      message: '馬會接口暫時繁忙或維護中，前端將顯示本機最近記錄，亦可透過貼上文字手動更新。',
      fetchedAt: new Date().toISOString()
    });
  } catch (err) {
    return res.status(200).json({
      live: false,
      source: 'error',
      message: '連線查詢逾時，請稍後再試或改用智能貼上更新。',
      fetchedAt: new Date().toISOString()
    });
  }
}
