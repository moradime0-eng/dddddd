import { inject } from '@angular/core';
import { CanActivateFn, Router } from '@angular/router';
import { catchError, map, of } from 'rxjs';
import { AuthService } from './auth.service';

export const authGuard: CanActivateFn = () => {
  const auth = inject(AuthService);
  const router = inject(Router);

  return auth.setupStatus().pipe(
    map((response) => {
      if (response.data?.setupRequired) {
        return router.createUrlTree(['/auth/initial-setup']);
      }

      return auth.isAuthenticated() ? true : router.createUrlTree(['/auth/login']);
    }),
    catchError(() => of(router.createUrlTree(['/auth/login']))),
  );
};

export const loginAvailabilityGuard: CanActivateFn = () => {
  const auth = inject(AuthService);
  const router = inject(Router);

  return auth.setupStatus().pipe(
    map((response) => response.data?.setupRequired ? router.createUrlTree(['/auth/initial-setup']) : true),
    catchError(() => of(true)),
  );
};

export const setupGuard: CanActivateFn = () => {
  const auth = inject(AuthService);
  const router = inject(Router);

  return auth.setupStatus().pipe(
    map((response) => response.data?.setupRequired ? true : router.createUrlTree(['/auth/login'])),
    catchError(() => of(router.createUrlTree(['/auth/login']))),
  );
};

export const authenticatedOnlyGuard: CanActivateFn = () => {
  const auth = inject(AuthService);
  const router = inject(Router);

  if (auth.isAuthenticated()) {
    return true;
  }

  return router.createUrlTree(['/auth/login']);
};

export const guestGuard: CanActivateFn = () => {
  const auth = inject(AuthService);
  const router = inject(Router);
  return auth.isAuthenticated() ? router.createUrlTree(['/dashboard']) : true;
};

export const roleGuard: CanActivateFn = () => true;
export const permissionGuard: CanActivateFn = () => true;
export const sessionGuard: CanActivateFn = () => true;
