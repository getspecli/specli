@checkout
Feature: Checkout
  As a customer
  I want to pay for my cart
  So that my order is shipped

  Background:
    Given a cart with 2 items

  @happy
  Scenario: Successful payment
    When I pay with a valid card
    Then the order is "confirmed"
    And a confirmation mail is sent

  Scenario Outline: Shipping costs
    Given I live in <country>
    When I choose "standard" shipping
    Then the shipping costs are <costs>

    Examples:
      | country | costs |
      | CH      | 0     |
      | DE      | 9.90  |
