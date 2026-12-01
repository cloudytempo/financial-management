import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, catchError, map, shareReplay, throwError } from 'rxjs';

export interface HolidayEvent {
  id: string;
  title: string;
  type: 'Public holiday';
  event_date: string;
  event_time: null;
  source: 'holiday';
  estimated: boolean;
}

interface HolidayResponse {
  code: string;
  country: string;
  year: number;
  holidays: { date: string; name: string; estimated?: boolean }[];
}

@Injectable({ providedIn: 'root' })
export class Holidays {
  private http = inject(HttpClient);
  private cache = new Map<string, Observable<HolidayResponse>>();

  country() {
    return this.http.get<{ countryCode: string }>('https://api.bigdatacloud.net/data/reverse-geocode-client').pipe(map((r) => {
      if (!/^[A-Z]{2}$/.test(r.countryCode || '')) throw new Error('Country not detected');
      return r.countryCode;
    }));
  }

  year(country: string, year: number): Observable<HolidayResponse> {
    const key = `${country}-${year}`;
    const cached = this.cache.get(key);
    if (cached) return cached;
    const request = this.http.get<HolidayResponse>(`https://openworkdays.com/api/v1/${country.toLowerCase()}/${year}.json`).pipe(
      map((r) => {
        if (r.code !== country || r.year !== year || typeof r.country !== 'string' || !Array.isArray(r.holidays) ||
            r.holidays.some((h) => !h || typeof h.name !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(h.date))) throw new Error('Invalid holiday data');
        return r;
      }),
      catchError((error) => { this.cache.delete(key); return throwError(() => error); }),
      shareReplay({ bufferSize: 1, refCount: false }),
    );
    this.cache.set(key, request);
    return request;
  }
}
