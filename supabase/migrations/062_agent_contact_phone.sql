-- The number a customer can call or message when their chat is assigned to a team member.
-- Sent to the customer with the assignment message; NULL means no message is sent.
ALTER TABLE profiles ADD COLUMN IF NOT EXISTS phone TEXT;
