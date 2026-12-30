from unittest import TestCase
from service_lifetime import WindowLifetime


class LifetimeTests(TestCase):
    def setUp(self):
        self.now=0
        self.visible=True
        self.life=WindowLifetime(native=lambda title:self.visible,clock=lambda:self.now)
        self.action('one')

    def action(self,window,closing=False):
        self.life.begin(window,closing)
        self.life.end()

    def advance(self,seconds):
        self.now+=seconds
        return self.life.should_stop()

    def test_frozen_or_minimized_window_outlives_suspended_browser_timers(self):
        for seconds in [601,3600,86400,24*86400]:
            self.assertFalse(self.advance(seconds))
        self.visible=None
        self.assertFalse(self.advance(3600))
        self.assertFalse(self.advance(86400))
        self.visible=True
        self.assertFalse(self.advance(86400))

    def test_only_the_final_close_stops_the_service(self):
        self.action('two')
        self.action('one',True)
        self.assertFalse(self.advance(3600))
        self.visible=False
        self.action('two',True)
        self.assertFalse(self.advance(2))
        self.assertTrue(self.advance(3))

    def test_reload_and_wakeup_cancel_pending_shutdown(self):
        self.visible=False
        self.action('one',True)
        self.assertFalse(self.advance(2))
        self.action('two')
        self.assertFalse(self.advance(10))
        self.assertFalse(self.advance(7200))
        self.visible=True
        self.assertFalse(self.advance(120))

    def test_window_crash_without_close_event(self):
        self.visible=False
        self.assertFalse(self.advance(600))
        self.assertFalse(self.advance(10))
        self.assertTrue(self.advance(5))

    def test_waits_for_in_progress_request(self):
        self.life.begin('one')
        self.action('one',True)
        self.visible=False
        self.assertFalse(self.advance(3600))
        self.assertFalse(self.advance(3600))
        self.life.end()
        self.assertFalse(self.advance(2))
        self.assertTrue(self.advance(3))

