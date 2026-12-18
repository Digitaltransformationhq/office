import React from 'react';
import { Card, CardContent, CardHeader, CardTitle } from './Card';
import { Button } from './Button';

interface ForgotPasswordProps {
  onBack: () => void;
}

/**
 * Only an admin can reset a password: Team, Users, Edit. The emailed code this
 * page used to offer was never sent, and the server gave it to whoever asked.
 */
export function ForgotPassword({ onBack }: ForgotPasswordProps) {
  return (
    <div className="min-h-screen bg-background flex items-center justify-center p-4">
      <div className="w-full max-w-md">
        <h1 className="mb-8 text-center text-4xl text-primary">KAPS & Co.</h1>
        <Card>
          <CardHeader>
            <CardTitle>Forgot your password?</CardTitle>
          </CardHeader>
          <CardContent>
            <p className="mb-5 text-sm leading-relaxed text-muted-foreground">
              Ask the admin to set a new one for you. Sign in with it, then change it to your own in Settings.
            </p>
            <Button type="button" className="w-full" onClick={onBack}>Back to sign in</Button>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
