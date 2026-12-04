/* Generates the data-table scale-test CSV quickly (used by tests/big/scale_test.py).
 *   gen_csv <rows> <out.csv>   -> prints JSON checksums on stdout
 * Columns: id (int), amount (2-decimal float, may be negative), category (short text, 16 values),
 *          day (ISO date), qty (int 0..999, ~5% blank), code (4 random lower-case letters). */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>

static uint64_t s = 88172645463325252ULL;
static inline uint64_t rnd(void) { s ^= s << 13; s ^= s >> 7; s ^= s << 17; return s; }

static const char *CATS[16] = {"alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel",
                               "india", "juliet", "kilo", "lima", "mike", "november", "oscar", "papa"};
static int days_in(int y, int m) {
  static const int d[12] = {31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31};
  if (m == 2 && ((y % 4 == 0 && y % 100 != 0) || y % 400 == 0)) return 29;
  return d[m - 1];
}

int main(int argc, char **argv) {
  if (argc < 3) { fprintf(stderr, "usage: gen_csv rows out.csv\n"); return 2; }
  long long n = atoll(argv[1]);
  FILE *f = fopen(argv[2], "wb");
  if (!f) { perror("open"); return 1; }
  static char buf[1 << 22];
  setvbuf(f, NULL, _IOFBF, 1 << 24);
  /* precompute ISO dates 2000-01-01 .. +9999 days */
  static char dates[10000][11];
  { int y = 2000, m = 1, d = 1; for (int i = 0; i < 10000; i++) { snprintf(dates[i], 11, "%04d-%02d-%02d", y, m, d); if (++d > days_in(y, m)) { d = 1; if (++m > 12) { m = 1; y++; } } } }
  fputs("id,amount,category,day,qty,code\n", f);
  long long sumCents = 0, sumQty = 0, qtyCount = 0, gt50k = 0, minC = 1LL << 62, maxC = -(1LL << 62);
  size_t bn = 0;
  for (long long i = 1; i <= n; i++) {
    uint64_t r = rnd();
    long long cents = (long long)(r % 10100000ULL) - 100000;  /* -1000.00 .. 99999.99 */
    int cat = (int)((r >> 32) & 15);
    uint64_t r2 = rnd();
    int day = (int)(r2 % 9000);
    int qty = (int)((r2 >> 20) % 1000);
    int blank = ((r2 >> 40) % 100) < 5;
    char code[5]; uint64_t r3 = rnd();
    for (int k = 0; k < 4; k++) { code[k] = 'a' + (char)(r3 % 26); r3 /= 26; }
    code[4] = 0;
    sumCents += cents; if (cents > 5000000) gt50k++;
    if (cents < minC) minC = cents; if (cents > maxC) maxC = cents;
    if (!blank) { sumQty += qty; qtyCount++; }
    long long ac = cents < 0 ? -cents : cents;
    char qs[8]; if (blank) qs[0] = 0; else snprintf(qs, sizeof qs, "%d", qty);
    bn += snprintf(buf + bn, sizeof buf - bn, "%lld,%s%lld.%02lld,%s,%s,%s,%s\n", i, cents < 0 ? "-" : "", ac / 100, ac % 100, CATS[cat], dates[day], qs, code);
    if (bn > sizeof buf - 256) { fwrite(buf, 1, bn, f); bn = 0; }
  }
  fwrite(buf, 1, bn, f);
  fclose(f);
  printf("{\"rows\":%lld,\"sumCents\":%lld,\"minCents\":%lld,\"maxCents\":%lld,\"gt50k\":%lld,\"sumQty\":%lld,\"qtyCount\":%lld}\n",
         n, sumCents, minC, maxC, gt50k, sumQty, qtyCount);
  return 0;
}
